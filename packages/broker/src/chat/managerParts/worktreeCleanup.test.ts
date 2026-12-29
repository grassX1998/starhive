import { spawn, type ChildProcess } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer, type Server } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it, vi } from 'vitest'

import type { EngineAdapter } from '../contracts.js'
import { closeAdaptersWithTimeout } from '../host/ipcDispatch.js'
import { cleanupWorktreeOrphans } from './worktreeCleanup.js'

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM'
  }
}

const tempDirs: string[] = []
const spawnedChildren: ChildProcess[] = []
const servers: Server[] = []

afterEach(async () => {
  for (const server of servers.splice(0)) {
    await new Promise<void>(resolve => server.close(() => resolve()))
  }
  const pids: number[] = []
  for (const child of spawnedChildren.splice(0)) {
    if (typeof child.pid === 'number' && child.pid > 0) {
      pids.push(child.pid)
      if (isPidAlive(child.pid)) {
        try {
          process.kill(child.pid, 'SIGKILL')
        } catch {
          // already exited
        }
      }
    }
  }
  const deadline = Date.now() + 1_500
  while (Date.now() < deadline) {
    if (pids.every(pid => !isPidAlive(pid))) break
    await new Promise(resolve => setTimeout(resolve, 20))
  }
  expect(pids.filter(isPidAlive)).toEqual([])
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true })
  }
})

/** 在子进程内绑定 Unix socket 后直接 SIGKILL，制造真实的无监听者死 socket 文件。 */
async function createDeadUnixSocket(sockPath: string): Promise<void> {
  const child = spawn(
    process.execPath,
    [
      '-e',
      `const net = require('node:net');
       const s = net.createServer();
       s.listen(${JSON.stringify(sockPath)}, () => {
         process.stdout.write('READY\\n');
       });`,
    ],
    { stdio: ['ignore', 'pipe', 'ignore'] },
  )
  spawnedChildren.push(child)
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('timeout creating dead socket')), 3_000)
    child.stdout.on('data', chunk => {
      if (chunk.toString('utf8').includes('READY')) {
        clearTimeout(timer)
        resolve()
      }
    })
    child.once('error', err => {
      clearTimeout(timer)
      reject(err)
    })
  })
  child.kill('SIGKILL')
  await new Promise<void>(resolve => {
    if (child.exitCode !== null || child.signalCode !== null) resolve()
    else child.once('exit', () => resolve())
  })
}

describe('worktree orphan cleanup & host shutdown', () => {
  it.skipIf(process.platform !== 'linux')(
    'terminates only processes whose cwd is within target worktree and leaves unrelated processes alive',
    async () => {
      const root = await mkdtemp(join(tmpdir(), 'sh-wt-clean-'))
      tempDirs.push(root)
      const targetWt = join(root, 'task-alpha-1234567890')
      const targetSub = join(targetWt, 'sub')
      const unrelatedDir = join(root, 'task-beta-9999999999')
      await mkdir(targetSub, { recursive: true })
      await mkdir(unrelatedDir, { recursive: true })

      const targetChild = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
        cwd: targetSub,
        stdio: 'ignore',
      })
      const unrelatedChild = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
        cwd: unrelatedDir,
        stdio: 'ignore',
      })
      spawnedChildren.push(targetChild, unrelatedChild)

      // 等待子进程完成 chdir 进入目标 cwd
      await new Promise(resolve => setTimeout(resolve, 100))
      expect(isPidAlive(targetChild.pid!)).toBe(true)
      expect(isPidAlive(unrelatedChild.pid!)).toBe(true)

      const result = await cleanupWorktreeOrphans({
        worktreePath: targetWt,
        graceMs: 250,
        killWaitMs: 500,
      })

      expect(result.killedPids).toContain(targetChild.pid!)
      expect(result.killedPids).not.toContain(unrelatedChild.pid!)
      expect(isPidAlive(targetChild.pid!)).toBe(false)
      expect(isPidAlive(unrelatedChild.pid!)).toBe(true)
    },
  )

  it.skipIf(process.platform === 'win32')(
    'removes dead worktree sockets (including truncated prefix) while preserving live sockets and regular files',
    async () => {
      const root = await mkdtemp(join(tmpdir(), 'sh-wt-sock-'))
      tempDirs.push(root)
      const wtName = 'feat-orphan-socket-cleanup-test-123456'
      const wtPath = join(root, wtName)
      await mkdir(wtPath, { recursive: true })

      const deadTruncated = join(root, 'feat-orphan-socket-cleanup-t')
      const liveSocket = join(root, 'feat-orphan-socket-cleanup-te')
      const regularFile = join(root, `${wtName}.txt`)

      await createDeadUnixSocket(deadTruncated)
      await writeFile(regularFile, 'keep', 'utf8')
      const liveServer = createServer()
      servers.push(liveServer)
      await new Promise<void>((resolve, reject) => {
        liveServer.once('error', reject)
        liveServer.listen(liveSocket, () => resolve())
      })

      expect(existsSync(deadTruncated)).toBe(true)
      expect(existsSync(liveSocket)).toBe(true)

      const result = await cleanupWorktreeOrphans({ worktreePath: wtPath })

      expect(result.removedSockets).toEqual([deadTruncated])
      expect(existsSync(deadTruncated)).toBe(false)
      expect(existsSync(liveSocket)).toBe(true)
      expect(existsSync(regularFile)).toBe(true)
    },
  )

  it('closeAdaptersWithTimeout deduplicates adapters, awaits close(), and honors timeout bound', async () => {
    let closed = false
    const closeSlow = vi.fn(async () => {
      await new Promise(resolve => setTimeout(resolve, 40))
      closed = true
    })
    const slowAdapter = { close: closeSlow } as unknown as EngineAdapter
    await closeAdaptersWithTimeout([slowAdapter, slowAdapter, null], 1_000)
    expect(closeSlow).toHaveBeenCalledTimes(1)
    expect(closed).toBe(true)

    const hangingAdapter = {
      close: () => new Promise<void>(() => undefined),
    } as unknown as EngineAdapter
    const started = Date.now()
    await closeAdaptersWithTimeout([hangingAdapter], 60)
    expect(Date.now() - started).toBeLessThan(500)
  })
})
