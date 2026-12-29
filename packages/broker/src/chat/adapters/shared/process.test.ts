import { spawn, type ChildProcess } from 'node:child_process'

import { afterEach, describe, expect, it, vi } from 'vitest'

import { killChildGroup } from '../../managerParts/taskSetupRunner.js'
import { killChildOrGroup, parseLinuxProcStat, terminateChildProcess } from './process.js'

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM'
  }
}

const trackedChildren: ChildProcess[] = []
const trackedPids: number[] = []

function killPidOrGroupHard(pid: number): void {
  if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid) return
  if (process.platform !== 'win32') {
    try {
      process.kill(-pid, 'SIGKILL')
    } catch {
      // 非进程组长或已退出时回退单进程
    }
  }
  try {
    process.kill(pid, 'SIGKILL')
  } catch {
    // already gone
  }
}

afterEach(async () => {
  const pidsToCheck = new Set<number>()
  for (const child of trackedChildren.splice(0)) {
    if (typeof child.pid === 'number' && child.pid > 0) {
      pidsToCheck.add(child.pid)
      if (child.exitCode === null && child.signalCode === null) {
        killPidOrGroupHard(child.pid)
      } else if (isPidAlive(child.pid)) {
        killPidOrGroupHard(child.pid)
      }
    }
  }
  for (const pid of trackedPids.splice(0)) {
    pidsToCheck.add(pid)
    if (isPidAlive(pid)) killPidOrGroupHard(pid)
  }
  const deadline = Date.now() + 1_500
  while (Date.now() < deadline) {
    const alive = [...pidsToCheck].filter(pid => isPidAlive(pid))
    if (alive.length === 0) break
    for (const pid of alive) killPidOrGroupHard(pid)
    await new Promise(resolve => setTimeout(resolve, 20))
  }
  expect([...pidsToCheck].filter(pid => isPidAlive(pid))).toEqual([])
})

describe('process group termination safety & orphan cleanup', () => {
  it('never sends process.kill(-pid) to an already reaped child process (prevents PID reuse kill)', () => {
    const killSpy = vi.spyOn(process, 'kill')
    try {
      const reapedChild = {
        pid: 999999,
        exitCode: 0,
        signalCode: null,
        kill: vi.fn(() => true),
      } as unknown as ChildProcess

      expect(killChildOrGroup(reapedChild, 'SIGTERM', true)).toBe(false)
      expect(killSpy).not.toHaveBeenCalled()

      killChildGroup(reapedChild)
      expect(killSpy).not.toHaveBeenCalled()
    } finally {
      killSpy.mockRestore()
    }
  })

  it.skipIf(process.platform === 'win32')(
    'cleans up background grandchildren in detached process group even when leader exits after stdin.end()',
    async () => {
      // Spawn detached leader that starts a background sleep grandchild, prints grandchild PID, then blocks on cat (stdin)
      const child = spawn(
        '/bin/sh',
        ['-c', 'sleep 30 >/dev/null 2>&1 & echo $!; exec cat'],
        {
          detached: true,
          stdio: ['pipe', 'pipe', 'ignore'],
        },
      )
      trackedChildren.push(child)

      const grandChildPid = await new Promise<number>((resolve, reject) => {
        let out = ''
        const timer = setTimeout(() => reject(new Error('timed out waiting for grandchild pid')), 3_000)
        child.stdout.on('data', chunk => {
          out += chunk.toString('utf8')
          const line = out.trim().split('\n')[0]
          if (line && /^\d+$/.test(line)) {
            clearTimeout(timer)
            resolve(Number(line))
          }
        })
        child.once('error', err => {
          clearTimeout(timer)
          reject(err)
        })
      })
      trackedPids.push(grandChildPid)

      expect(isPidAlive(grandChildPid)).toBe(true)

      // terminateChildProcess closes stdin -> leader (cat) exits immediately,
      // and cleanupExitedProcessGroup must still terminate the lingering grandchild in the detached process group.
      await terminateChildProcess(child, {
        graceMs: 2_000,
        sigtermMs: 500,
        endStdin: true,
        killGroup: true,
      })

      const deadline = Date.now() + 2_000
      while (isPidAlive(grandChildPid) && Date.now() < deadline) {
        await new Promise(r => setTimeout(r, 25))
      }
      expect(isPidAlive(grandChildPid)).toBe(false)

      // Subsequent killChildOrGroup must be a no-op (group already cleaned & leader reaped)
      const killSpy = vi.spyOn(process, 'kill')
      try {
        expect(killChildOrGroup(child, 'SIGKILL', true)).toBe(false)
        expect(killSpy).not.toHaveBeenCalled()
      } finally {
        killSpy.mockRestore()
      }
    },
  )

  it.skipIf(process.platform === 'win32')(
    'still cleans detached process group when leader exits before killChildOrGroup(SIGTERM)',
    async () => {
      // Leader spawns a background grandchild sleep and exits immediately (endStdin: false triggers killChildOrGroup first).
      const child = spawn('/bin/sh', ['-c', 'sleep 30 >/dev/null 2>&1 & echo $!; exit 0'], {
        detached: true,
        stdio: ['ignore', 'pipe', 'ignore'],
      })
      trackedChildren.push(child)

      const grandChildPid = await new Promise<number>((resolve, reject) => {
        let out = ''
        const timer = setTimeout(() => reject(new Error('timed out waiting for grandchild pid')), 3_000)
        child.stdout.on('data', chunk => {
          out += chunk.toString('utf8')
          const line = out.trim().split('\n')[0]
          if (line && /^\d+$/.test(line)) {
            clearTimeout(timer)
            resolve(Number(line))
          }
        })
        child.once('error', err => {
          clearTimeout(timer)
          reject(err)
        })
      })
      trackedPids.push(grandChildPid)

      // Wait for leader to be reaped BEFORE calling terminateChildProcess(..., { endStdin: false })
      await new Promise<void>(resolve => {
        if (child.exitCode !== null || child.signalCode !== null) resolve()
        else child.once('exit', () => resolve())
      })
      expect(isPidAlive(grandChildPid)).toBe(true)

      await terminateChildProcess(child, {
        endStdin: false,
        graceMs: 500,
        sigtermMs: 300,
        killGroup: true,
      })

      const deadline = Date.now() + 2_000
      while (isPidAlive(grandChildPid) && Date.now() < deadline) {
        await new Promise(r => setTimeout(r, 25))
      }
      expect(isPidAlive(grandChildPid)).toBe(false)
    },
  )

  it('parseLinuxProcStat parses comm containing spaces and closing parentheses', () => {
    const raw =
      '12345 (chrome (headless) shell) S 678 12345 12345 0 -1 4194304 1 0 0 0 0 0 0 0 20 0 1 0 987654 0 0'
    expect(parseLinuxProcStat(12345, raw)).toEqual({
      pid: 12345,
      ppid: 678,
      pgid: 12345,
      startTime: '987654',
    })
  })

  it.skipIf(process.platform !== 'linux')(
    'reaps detached-PGID grandchild (setsid/new process group) on Linux even after leader exits',
    async () => {
      // Leader spawns a grandchild with detached: true (new PGID, escaping kill(-leader.pid))
      const leaderScript = `
        import { spawn } from 'node:child_process'
        const gc = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
          detached: true,
          stdio: 'ignore',
        })
        gc.unref()
        process.stdout.write(String(gc.pid) + '\\n')
        process.stdin.resume()
        process.stdin.on('end', () => process.exit(0))
      `
      const child = spawn(process.execPath, ['--input-type=module', '-e', leaderScript], {
        detached: true,
        stdio: ['pipe', 'pipe', 'ignore'],
      })
      trackedChildren.push(child)

      const grandChildPid = await new Promise<number>((resolve, reject) => {
        let out = ''
        const timer = setTimeout(() => reject(new Error('timed out waiting for detached grandchild pid')), 3_000)
        child.stdout.on('data', chunk => {
          out += chunk.toString('utf8')
          const line = out.trim().split('\n')[0]
          if (line && /^\d+$/.test(line)) {
            clearTimeout(timer)
            resolve(Number(line))
          }
        })
        child.once('error', err => {
          clearTimeout(timer)
          reject(err)
        })
      })
      trackedPids.push(grandChildPid)

      expect(isPidAlive(grandChildPid)).toBe(true)

      await terminateChildProcess(child, {
        graceMs: 1_500,
        sigtermMs: 500,
        endStdin: true,
        killGroup: true,
      })

      const deadline = Date.now() + 2_000
      while (isPidAlive(grandChildPid) && Date.now() < deadline) {
        await new Promise(r => setTimeout(r, 25))
      }
      expect(isPidAlive(grandChildPid)).toBe(false)
    },
  )
})
