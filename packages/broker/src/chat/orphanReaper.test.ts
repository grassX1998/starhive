import { spawn } from 'node:child_process'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it, vi } from 'vitest'

import type { Logger } from '../log.js'
import type { ChatMeta } from './log.js'
import {
  createOrphanReaperController,
  detectSystemdUserPid,
  runOrphanProcessReconcile,
  type OrphanProcessSnapshot,
} from './orphanReaper.js'

const MY_UID = 1000
const SYSTEMD_USER_PID = 1478
const TEST_ROOT = '/srv/starhive-broker2'
const TEST_WORKTREES = '/srv/starhive-broker2/worktrees'
const TEST_TMP = '/tmp'

function makeProc(overrides: Partial<OrphanProcessSnapshot> & { pid: number }): OrphanProcessSnapshot {
  return {
    ppid: SYSTEMD_USER_PID,
    uid: MY_UID,
    startTime: `st-${overrides.pid}`,
    comm: 'node',
    cmdline: '/usr/bin/node worker.mjs',
    cwd: '/srv/other',
    cwdDeleted: false,
    ...overrides,
  }
}

function makeChatMeta(overrides: Partial<ChatMeta> & { chatId: string }): ChatMeta {
  return {
    engine: 'codex',
    cwd: '/srv/project',
    mode: 'agent',
    createdAt: '2026-12-29T00:00:00.000Z',
    updatedAt: '2026-12-29T00:00:00.000Z',
    hostInstances: [],
    pendingNativeConfirms: [],
    ...overrides,
  } as ChatMeta
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM'
  }
}

const tempDirs: string[] = []
const realPidsToCleanup: number[] = []

afterEach(async () => {
  vi.useRealTimers()
  const lingering: number[] = []
  for (const pid of realPidsToCleanup.splice(0)) {
    if (isPidAlive(pid)) {
      if (process.platform !== 'win32') {
        try {
          process.kill(-pid, 'SIGKILL')
        } catch {
          // fallback to single pid
        }
      }
      try {
        process.kill(pid, 'SIGKILL')
      } catch {
        // already exited
      }
      const deadline = Date.now() + 1_000
      while (isPidAlive(pid) && Date.now() < deadline) {
        await new Promise(resolve => setTimeout(resolve, 20))
      }
    }
    if (isPidAlive(pid)) lingering.push(pid)
  }
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true })
  }
  expect(lingering).toEqual([])
})

describe('orphan process reaper', () => {
  it('detectSystemdUserPid finds only current user systemd --user process', () => {
    const procs: OrphanProcessSnapshot[] = [
      makeProc({ pid: 1, ppid: 0, uid: 0, comm: 'systemd', cmdline: '/sbin/init' }),
      makeProc({ pid: 999, ppid: 1, uid: 2000, comm: 'systemd', cmdline: '/lib/systemd/systemd --user' }),
      makeProc({ pid: SYSTEMD_USER_PID, ppid: 1, uid: MY_UID, comm: 'systemd', cmdline: '/lib/systemd/systemd --user' }),
    ]
    expect(detectSystemdUserPid(procs, MY_UID)).toBe(SYSTEMD_USER_PID)
    expect(detectSystemdUserPid(procs, 3000)).toBeNull()
  })

  it('strictly protects other UIDs, non-orphans, whitelisted services, active tasks, and non-worktree dirs', async () => {
    const activeWt = `${TEST_WORKTREES}/repo/task-active-111`
    const sharedWt = `${TEST_WORKTREES}/repo/task-shared-222`
    const metas: ChatMeta[] = [
      makeChatMeta({
        chatId: 'activechat01',
        cwd: activeWt,
        worktree: { path: activeWt, branch: 'task/active', baseBranch: 'master', managed: true },
      }),
      makeChatMeta({
        chatId: 'activechat02',
        cwd: sharedWt,
        worktree: { path: sharedWt, branch: 'task/shared', baseBranch: 'master', managed: true },
      }),
      makeChatMeta({
        chatId: 'closedchat01',
        cwd: '/srv/user-main-repo',
        closedAt: '2026-12-29T01:00:00.000Z',
        worktree: { path: sharedWt, branch: 'task/shared', baseBranch: 'master', managed: true },
      }),
      makeChatMeta({
        chatId: 'closedbutrunning',
        cwd: `${TEST_WORKTREES}/repo/task-still-running`,
        closedAt: '2026-12-29T01:00:00.000Z',
        worktree: {
          path: `${TEST_WORKTREES}/repo/task-still-running`,
          branch: 'task/running',
          baseBranch: 'master',
          managed: true,
        },
      }),
    ]

    const procs: OrphanProcessSnapshot[] = [
      makeProc({ pid: SYSTEMD_USER_PID, ppid: 1, comm: 'systemd', cmdline: '/lib/systemd/systemd --user' }),
      // 其他 UID
      makeProc({ pid: 2001, uid: 2000, cwd: `${TEST_WORKTREES}/repo/deleted-wt`, cwdDeleted: true }),
      // 非孤儿（挂在正常 tmux / agent-host 下）
      makeProc({ pid: 2002, ppid: 5555, cwd: `${TEST_WORKTREES}/repo/deleted-wt`, cwdDeleted: true }),
      // 核心服务白名单 comm
      makeProc({ pid: 2003, comm: 'redis-server', cwd: `${TEST_WORKTREES}/repo/deleted-wt`, cwdDeleted: true }),
      makeProc({ pid: 2004, comm: 'tmux: server', cwd: `${TEST_WORKTREES}/repo/deleted-wt`, cwdDeleted: true }),
      // 核心服务白名单 cmdline
      makeProc({
        pid: 2005,
        cmdline: `/usr/bin/node ${TEST_ROOT}/current/main.mjs run --root ${TEST_ROOT}`,
        cwd: `${TEST_WORKTREES}/repo/deleted-wt`,
        cwdDeleted: true,
      }),
      makeProc({
        pid: 2006,
        cmdline: '/usr/bin/python3 gluttonous-agent',
        cwd: `${TEST_WORKTREES}/repo/deleted-wt`,
        cwdDeleted: true,
      }),
      makeProc({
        pid: 2013,
        cmdline: '/usr/bin/node /opt/starhive-launcher/main.mjs',
        cwd: `${TEST_WORKTREES}/repo/deleted-wt`,
        cwdDeleted: true,
      }),
      // extraProtectedPids
      makeProc({ pid: 2007, cwd: `${TEST_WORKTREES}/repo/deleted-wt`, cwdDeleted: true }),
      // 活跃任务 worktree
      makeProc({ pid: 2008, cwd: `${activeWt}/sub`, cwdDeleted: true }),
      // 与活跃任务共享的 worktree
      makeProc({ pid: 2009, cwd: sharedWt }),
      // closedAt 已设但 isChatActive 返回 true
      makeProc({ pid: 2010, cwd: `${TEST_WORKTREES}/repo/task-still-running` }),
      // 普通主仓库目录（不在 worktreesDir 内）
      makeProc({ pid: 2011, cwd: '/srv/user-main-repo' }),
      // 目录仍存在的测试临时目录（可能是正在运行的单测）
      makeProc({ pid: 2012, cwd: `${TEST_TMP}/starhive-launcher-live123`, cwdDeleted: false }),
    ]

    const signaled: Array<{ pid: number; sig: NodeJS.Signals }> = []
    const logger: Logger = {
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
    }

    const result = await runOrphanProcessReconcile({
      root: TEST_ROOT,
      worktreesDir: TEST_WORKTREES,
      tempRoot: TEST_TMP,
      myUid: MY_UID,
      extraProtectedPids: new Set([2007]),
      isChatActive: chatId => chatId === 'closedbutrunning',
      scanProcesses: () => procs,
      loadChatMetas: async () => metas,
      signalProcess: (pid, sig) => {
        signaled.push({ pid, sig })
        return true
      },
      isProcessStillAlive: () => true,
      logger,
    })

    expect(result.matchedOrphans).toBe(0)
    expect(result.terminatedCount).toBe(0)
    expect(signaled).toEqual([])
    expect(logger.info).not.toHaveBeenCalled()
    expect(logger.debug).toHaveBeenCalledTimes(1)
  })

  it('reaps deleted_worktree, closed_chat, and deleted_test_temp orphans with SIGTERM -> SIGKILL escalation', async () => {
    const closedWt = `${TEST_WORKTREES}/repo/task-closed-999`
    const metas: ChatMeta[] = [
      makeChatMeta({
        chatId: 'closedchat99',
        cwd: closedWt,
        archived: true,
        worktree: { path: closedWt, branch: 'task/closed', baseBranch: 'master', managed: true },
      }),
    ]

    const alive = new Map<number, string>([
      [3001, 'st-3001'], // deleted_worktree: SIGTERM 立即退出
      [3002, 'st-3002'], // closed_chat worktree: 忽略 SIGTERM，SIGKILL 退出
      [3003, 'st-3003'], // closed_chat agent-host cmdline: SIGTERM 退出
      [3004, 'st-3004'], // deleted_test_temp: SIGTERM 退出
      [3005, 'st-DIFFERENT'], // PID 复用（startTime 不匹配），应跳过不发信号
    ])

    const procs: OrphanProcessSnapshot[] = [
      makeProc({ pid: SYSTEMD_USER_PID, ppid: 1, comm: 'systemd', cmdline: '/lib/systemd/systemd --user' }),
      makeProc({ pid: 3001, ppid: 1, cwd: `${TEST_WORKTREES}/repo/task-gone-1`, cwdDeleted: true }),
      makeProc({ pid: 3002, ppid: SYSTEMD_USER_PID, cwd: `${closedWt}/pkg` }),
      makeProc({
        pid: 3003,
        ppid: SYSTEMD_USER_PID,
        cwd: '/srv/other',
        cmdline: `/usr/bin/node /srv/starhive-broker2/current/main.mjs agent-host closedchat99 --root ${TEST_ROOT}`,
      }),
      makeProc({
        pid: 3004,
        ppid: SYSTEMD_USER_PID,
        cmdline: `/usr/bin/node ${TEST_TMP}/starhive-launcher-abc123/releases/v1/main.mjs`,
        cwd: `${TEST_TMP}/starhive-launcher-abc123`,
        cwdDeleted: true,
      }),
      makeProc({ pid: 3005, ppid: 1, startTime: 'st-3005', cwd: `${TEST_WORKTREES}/repo/task-gone-2`, cwdDeleted: true }),
    ]

    const signals: Array<{ pid: number; sig: NodeJS.Signals }> = []
    const logger: Logger = {
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
    }

    const result = await runOrphanProcessReconcile({
      root: TEST_ROOT,
      worktreesDir: TEST_WORKTREES,
      tempRoot: TEST_TMP,
      myUid: MY_UID,
      graceMs: 30,
      killWaitMs: 30,
      scanProcesses: () => procs,
      loadChatMetas: async () => metas,
      signalProcess: (pid, sig) => {
        signals.push({ pid, sig })
        if (pid === 3002 && sig === 'SIGTERM') return true
        alive.delete(pid)
        return true
      },
      isProcessStillAlive: (pid, st) => alive.get(pid) === st,
      logger,
    })

    expect(result.matchedOrphans).toBe(5)
    expect(result.terminatedCount).toBe(4)
    expect(result.failedCount).toBe(0)
    expect(signals).toEqual([
      { pid: 3001, sig: 'SIGTERM' },
      { pid: 3002, sig: 'SIGTERM' },
      { pid: 3003, sig: 'SIGTERM' },
      { pid: 3004, sig: 'SIGTERM' },
      { pid: 3002, sig: 'SIGKILL' },
    ])
    expect(result.records).toEqual([
      expect.objectContaining({ pid: 3001, reason: 'deleted_worktree', signal: 'SIGTERM', exited: true }),
      expect.objectContaining({ pid: 3002, reason: 'closed_chat', chatId: 'closedchat99', signal: 'SIGKILL', exited: true }),
      expect.objectContaining({ pid: 3003, reason: 'closed_chat', chatId: 'closedchat99', signal: 'SIGTERM', exited: true }),
      expect.objectContaining({ pid: 3004, reason: 'deleted_test_temp', signal: 'SIGTERM', exited: true }),
    ])
    expect(logger.info).toHaveBeenCalledTimes(1)
  })

  it.each([
    'starhive-broker-exec-',
    'opencode-adapter-test-',
    'agy-adapter-',
    'codex-adapter-',
    'starhive-dsh-',
    'starhive-agy-',
    'starhive-codex-',
  ])('matches deleted_test_temp prefix %s only when cwdDeleted=true', async prefix => {
    const alive = new Map<number, string>([[3101, 'st-3101']])
    const procs: OrphanProcessSnapshot[] = [
      makeProc({ pid: SYSTEMD_USER_PID, ppid: 1, comm: 'systemd', cmdline: '/lib/systemd/systemd --user' }),
      makeProc({ pid: 3101, ppid: SYSTEMD_USER_PID, cwd: `${TEST_TMP}/${prefix}gone`, cwdDeleted: true }),
      makeProc({ pid: 3102, ppid: SYSTEMD_USER_PID, cwd: `${TEST_TMP}/${prefix}live`, cwdDeleted: false }),
    ]
    const result = await runOrphanProcessReconcile({
      root: TEST_ROOT,
      worktreesDir: TEST_WORKTREES,
      tempRoot: TEST_TMP,
      myUid: MY_UID,
      graceMs: 10,
      killWaitMs: 10,
      scanProcesses: () => procs,
      loadChatMetas: async () => [],
      signalProcess: pid => {
        alive.delete(pid)
        return true
      },
      isProcessStillAlive: (pid, st) => alive.get(pid) === st,
    })
    expect(result.records).toEqual([
      expect.objectContaining({ pid: 3101, reason: 'deleted_test_temp', exited: true }),
    ])
  })

  it('supports dryRun and periodic controller scheduling with stats tracking', async () => {
    vi.useFakeTimers()
    const procs: OrphanProcessSnapshot[] = [
      makeProc({ pid: 4001, ppid: 1, cwd: `${TEST_WORKTREES}/repo/task-dry-1`, cwdDeleted: true }),
    ]
    const signalSpy = vi.fn(() => true)
    const controller = createOrphanReaperController({
      root: TEST_ROOT,
      worktreesDir: TEST_WORKTREES,
      tempRoot: TEST_TMP,
      myUid: MY_UID,
      dryRun: true,
      initialDelayMs: 1_000,
      intervalMs: 5_000,
      now: () => Date.parse('2026-12-29T12:00:00.000Z'),
      scanProcesses: () => procs,
      loadChatMetas: async () => [],
      signalProcess: signalSpy,
      isProcessStillAlive: () => true,
    })

    controller.start()
    await vi.advanceTimersByTimeAsync(1_000)
    expect(controller.getStats().runs).toBe(1)
    expect(controller.getStats().totalMatched).toBe(1)
    expect(controller.getStats().totalTerminated).toBe(0)
    expect(signalSpy).not.toHaveBeenCalled()

    await vi.advanceTimersByTimeAsync(5_000)
    expect(controller.getStats().runs).toBe(2)

    controller.stop()
    await vi.advanceTimersByTimeAsync(10_000)
    expect(controller.getStats().runs).toBe(2)
  })

  it.skipIf(process.platform !== 'linux')(
    'reaps a real orphaned Linux process whose deleted cwd is inside worktreesDir',
    async () => {
      const root = await mkdtemp(join(tmpdir(), 'sh-reaper-e2e-'))
      tempDirs.push(root)
      const worktreesDir = join(root, 'worktrees')
      const deletedWt = join(worktreesDir, 'repo', 'task-orphan-e2e')
      await mkdir(deletedWt, { recursive: true })

      // 通过短命中间进程拉起 detached 孙进程并立刻退出，使孙进程被 PID 1 / systemd --user 收养为真实孤儿
      const orphanPid = await new Promise<number>((resolvePid, rejectPid) => {
        const spawner = spawn(
          process.execPath,
          [
            '-e',
            `const { spawn } = require('node:child_process');
             const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
               cwd: ${JSON.stringify(deletedWt)},
               detached: true,
               stdio: 'ignore',
             });
             child.unref();
             process.stdout.write(String(child.pid) + '\\n');
             process.exit(0);`,
          ],
          { stdio: ['ignore', 'pipe', 'ignore'] },
        )
        let out = ''
        spawner.stdout.on('data', chunk => {
          out += chunk.toString('utf8')
        })
        spawner.once('error', rejectPid)
        spawner.once('exit', () => {
          const parsed = Number.parseInt(out.trim(), 10)
          if (Number.isInteger(parsed) && parsed > 1) resolvePid(parsed)
          else rejectPid(new Error(`failed to spawn orphan pid: ${JSON.stringify(out)}`))
        })
      })
      realPidsToCleanup.push(orphanPid)

      // 删除 worktree 目录，使 /proc/<pid>/cwd 变为 "... (deleted)"
      await rm(deletedWt, { recursive: true, force: true })
      await new Promise(resolve => setTimeout(resolve, 100))
      expect(isPidAlive(orphanPid)).toBe(true)

      const result = await runOrphanProcessReconcile({
        root,
        worktreesDir,
        loadChatMetas: async () => [],
        graceMs: 250,
        killWaitMs: 500,
      })

      expect(result.records).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            pid: orphanPid,
            reason: 'deleted_worktree',
            exited: true,
          }),
        ]),
      )
      expect(isPidAlive(orphanPid)).toBe(false)
    },
  )
})
