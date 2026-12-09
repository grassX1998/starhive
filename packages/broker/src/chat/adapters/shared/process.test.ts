import { spawn, type ChildProcess } from 'node:child_process'

import { describe, expect, it, vi } from 'vitest'

import { killChildGroup } from '../../managerParts/taskSetupRunner.js'
import { killChildOrGroup, terminateChildProcess } from './process.js'

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM'
  }
}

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
})
