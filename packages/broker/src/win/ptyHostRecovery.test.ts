import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it, vi } from 'vitest'

import type { Logger } from '../log.js'
import { TmuxServerUnavailableError } from '../tmux.js'
import { WindowsConPtySessionManager } from './conptySessionManager.js'
import {
  resolvePtyHostEndpoint,
  WindowsPtyHostServer,
  type PtyProcessLike,
} from './ptyHost.js'
import {
  createWindowsPtyHostRecoveryController,
  ensureWindowsPtyHostOnStartup,
  formatWindowsPtyHostUnavailableMessage,
  type PtyHostRecoveryAttempt,
} from './ptyHostRecovery.js'

function createCaptureLogger(): { logger: Logger; warnings: string[]; infos: string[] } {
  const warnings: string[] = []
  const infos: string[] = []
  return {
    warnings,
    infos,
    logger: {
      debug: () => undefined,
      info: msg => infos.push(msg),
      warn: msg => warnings.push(msg),
      error: msg => warnings.push(msg),
    },
  }
}

function createMinimalPty(pid: number): PtyProcessLike {
  return {
    pid,
    write: () => undefined,
    resize: () => undefined,
    kill: () => undefined,
    onData: () => ({ dispose: () => undefined }),
    onExit: () => ({ dispose: () => undefined }),
  }
}

describe('Windows StarhivePtyHost recovery & ConPTY self-heal', () => {
  const cleanups: Array<() => Promise<void> | void> = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()?.()
    }
  })

  it('no-ops with unsupported on non-win32 platforms', async () => {
    const runPowerShell = vi.fn()
    const ctrl = createWindowsPtyHostRecoveryController({
      root: 'C:\\starhive',
      platform: 'linux',
      runPowerShell,
    })
    const res = await ctrl.recover('test')
    expect(res.status).toBe('unsupported')
    expect(res.triggered).toBe(false)
    expect(runPowerShell).not.toHaveBeenCalled()
  })

  it('coalesces concurrent recover calls (single-flight) and enforces cooldown throttling', async () => {
    let nowMs = 10_000
    let releaseInspect!: () => void
    const inspectGate = new Promise<void>(r => {
      releaseInspect = r
    })
    const calls: string[] = []
    const { logger, infos } = createCaptureLogger()

    const ctrl = createWindowsPtyHostRecoveryController({
      root: 'C:\\starhive',
      platform: 'win32',
      cooldownMs: 30_000,
      now: () => nowMs,
      logger,
      runPowerShell: async script => {
        calls.push(script)
        if (script.includes('Get-ScheduledTask')) {
          await inspectGate
          return JSON.stringify({
            status: 'ready',
            state: 'Ready',
            workingDirectory: 'C:\\starhive',
            arguments: '//B //Nologo "C:\\starhive\\state\\starhive-pty-host.vbs"',
          })
        }
        return JSON.stringify({ status: 'triggered' })
      },
    })

    const p1 = ctrl.recover('createInternal')
    const p2 = ctrl.recover('create')
    const p3 = ctrl.recover('attach')
    releaseInspect()
    const [r1, r2, r3] = await Promise.all([p1, p2, p3])

    expect(r1).toEqual(r2)
    expect(r2).toEqual(r3)
    expect(r1.status).toBe('triggered')
    expect(r1.triggered).toBe(true)
    expect(calls).toHaveLength(2) // 1 inspect + 1 start
    expect(infos.some(m => m.includes('started scheduled task'))).toBe(true)

    // Within 30s cooldown: throttled without invoking PowerShell
    nowMs += 5_000
    const throttled = await ctrl.recover('create')
    expect(throttled.status).toBe('cooldown')
    expect(throttled.triggered).toBe(false)
    expect(throttled.previousStatus).toBe('triggered')
    expect(throttled.cooldownRemainingMs).toBe(25_000)
    expect(calls).toHaveLength(2)

    // After cooldown expires: allowed again (Running state is idempotent without Start-ScheduledTask)
    nowMs += 26_000
    const ctrlRunning = createWindowsPtyHostRecoveryController({
      root: 'C:\\starhive',
      platform: 'win32',
      cooldownMs: 30_000,
      now: () => nowMs,
      runPowerShell: async script => {
        calls.push(script)
        return JSON.stringify({
          status: 'ready',
          state: 'Running',
          workingDirectory: 'C:\\starhive',
          arguments: '',
        })
      },
    })
    const runningRes = await ctrlRunning.recover('create')
    expect(runningRes.status).toBe('triggered')
    expect(runningRes.triggered).toBe(true)
    expect(calls).toHaveLength(3) // only inspect, no Start-ScheduledTask when already Running
  })

  it.each([
    {
      label: 'task missing',
      runPowerShell: async () => JSON.stringify({ status: 'task_missing', detail: 'scheduled task not found' }),
      expectedStatus: 'task_missing' as const,
      msgPattern: /未找到归属当前节点的计划任务/,
    },
    {
      label: 'task points to different root',
      runPowerShell: async () =>
        JSON.stringify({
          status: 'ready',
          state: 'Ready',
          workingDirectory: 'D:\\other-starhive',
          arguments: '',
        }),
      expectedStatus: 'task_missing' as const,
      msgPattern: /未找到归属当前节点的计划任务/,
    },
    {
      label: 'task disabled',
      runPowerShell: async () =>
        JSON.stringify({ status: 'failed', state: 'Disabled', detail: 'scheduled task is disabled' }),
      expectedStatus: 'failed' as const,
      msgPattern: /自动拉起 StarhivePtyHost 失败/,
    },
    {
      label: 'Start-ScheduledTask throws access denied',
      runPowerShell: async (script: string) => {
        if (script.includes('Get-ScheduledTask')) {
          return JSON.stringify({ status: 'ready', state: 'Ready', workingDirectory: 'C:\\starhive', arguments: '' })
        }
        throw new Error('Access is denied')
      },
      expectedStatus: 'failed' as const,
      msgPattern: /自动拉起 StarhivePtyHost 失败/,
    },
  ])('handles failure case ($label) with warning log and preserves failure across cooldown', async ({
    runPowerShell,
    expectedStatus,
    msgPattern,
  }) => {
    let nowMs = 50_000
    const { logger, warnings } = createCaptureLogger()
    const ctrl = createWindowsPtyHostRecoveryController({
      root: 'C:\\starhive',
      platform: 'win32',
      cooldownMs: 30_000,
      now: () => nowMs,
      logger,
      runPowerShell,
    })

    const first = await ctrl.recover('createInternal')
    expect(first.status).toBe(expectedStatus)
    expect(first.triggered).toBe(false)
    expect(warnings.length).toBeGreaterThanOrEqual(2)
    expect(formatWindowsPtyHostUnavailableMessage(first)).toMatch(msgPattern)

    nowMs += 3_000
    const second = await ctrl.recover('createInternal')
    expect(second.status).toBe('cooldown')
    expect(second.previousStatus).toBe(expectedStatus)
    // 冷却期内绝不把历史失败误报为“正在自动恢复”
    expect(formatWindowsPtyHostUnavailableMessage(second)).toMatch(msgPattern)
  })

  it('ensureWindowsPtyHostOnStartup runs repair before probing and triggers recovery only when unreachable', async () => {
    const order: string[] = []
    const recover = vi.fn(async (reason?: string): Promise<PtyHostRecoveryAttempt> => {
      order.push(`recover:${reason ?? ''}`)
      return { status: 'triggered', triggered: true, attemptedAt: Date.now() }
    })

    const resOffline = await ensureWindowsPtyHostOnStartup({
      root: 'C:\\starhive',
      platform: 'win32',
      repairTasks: async () => {
        order.push('repair')
        return { migrated: ['StarhivePtyHost'], vbsUpdated: [], skipped: [] }
      },
      checkPtyHostReady: async () => {
        order.push('probe')
        return false
      },
      recovery: { recover, lastAttempt: () => null },
    })
    expect(order).toEqual(['repair', 'probe', 'recover:broker_startup'])
    expect(resOffline.alreadyReady).toBe(false)
    expect(resOffline.recoveryAttempt?.status).toBe('triggered')

    recover.mockClear()
    const resOnline = await ensureWindowsPtyHostOnStartup({
      root: 'C:\\starhive',
      platform: 'win32',
      repairTasks: async () => ({ migrated: [], vbsUpdated: [], skipped: [] }),
      checkPtyHostReady: async () => true,
      recovery: { recover, lastAttempt: () => null },
    })
    expect(resOnline.alreadyReady).toBe(true)
    expect(resOnline.recoveryAttempt).toBeNull()
    expect(recover).not.toHaveBeenCalled()
  })

  it('WindowsConPtySessionManager self-heals on UNAVAILABLE and completes createInternal after bounded poll', async () => {
    const root = mkdtempSync(join(tmpdir(), 'starhive-pty-heal-'))
    cleanups.push(() => rmSync(root, { recursive: true, force: true }))
    const endpoint = resolvePtyHostEndpoint(root, 'linux')
    const { logger, infos } = createCaptureLogger()
    const availabilityEvents: boolean[] = []

    let host: WindowsPtyHostServer | null = null
    let pid = 5000
    const recover = vi.fn(async (): Promise<PtyHostRecoveryAttempt> => {
      // 模拟 Start-ScheduledTask 异步拉起 pty-host（60ms 后监听就绪）
      setTimeout(() => {
        host = new WindowsPtyHostServer({
          endpoint,
          spawnPty: () => createMinimalPty(++pid),
        })
        void host.listen()
      }, 60)
      return { status: 'triggered', triggered: true, attemptedAt: Date.now() }
    })
    cleanups.push(async () => {
      await host?.close(true)
    })

    const mgr = new WindowsConPtySessionManager({
      root,
      endpoint,
      timeoutMs: 500,
      recoveryWaitMs: 1_500,
      recoveryPollIntervalMs: 30,
      logger,
      onAvailabilityChange: ready => availabilityEvents.push(ready),
      recovery: { recover, lastAttempt: () => ({ status: 'triggered', triggered: true, attemptedAt: Date.now() }) },
    })

    await mgr.createInternal({
      name: 'chat-heal-1',
      cwd: root,
      command: ['node', 'main.mjs', 'agent-host', 'heal-1'],
    })
    expect(recover).toHaveBeenCalledTimes(1)
    expect(await mgr.has('chat-heal-1')).toBe(true)
    expect(availabilityEvents[0]).toBe(false)
    expect(availabilityEvents.at(-1)).toBe(true)
    expect(infos.some(m => m.includes('recovered during create'))).toBe(true)
  })

  it('WindowsConPtySessionManager logs diagnostic warning and throws accurate error on recovery failure vs in-progress recovery', async () => {
    const root = mkdtempSync(join(tmpdir(), 'starhive-pty-fail-'))
    cleanups.push(() => rmSync(root, { recursive: true, force: true }))
    const endpoint = resolvePtyHostEndpoint(root, 'linux')
    const { logger, warnings } = createCaptureLogger()

    const failAttempt: PtyHostRecoveryAttempt = {
      status: 'task_missing',
      triggered: false,
      attemptedAt: Date.now(),
      detail: 'scheduled task not found',
    }
    const mgrFail = new WindowsConPtySessionManager({
      root,
      endpoint,
      timeoutMs: 300,
      recoveryWaitMs: 500,
      recoveryPollIntervalMs: 25,
      logger,
      recovery: { recover: async () => failAttempt, lastAttempt: () => failAttempt },
    })

    let caughtFail: unknown
    try {
      await mgrFail.create({ kind: 'shell', cwd: root })
    } catch (e) {
      caughtFail = e
    }
    expect(caughtFail).toBeInstanceOf(TmuxServerUnavailableError)
    expect((caughtFail as TmuxServerUnavailableError).code).toBe('BAD_REQUEST')
    expect((caughtFail as Error).message).toContain('自动拉起 StarhivePtyHost 失败')
    expect(warnings.some(w => w.includes('named pipe ENOENT') && w.includes('recovery=task_missing'))).toBe(true)

    const triggeredAttempt: PtyHostRecoveryAttempt = {
      status: 'triggered',
      triggered: true,
      attemptedAt: Date.now(),
    }
    const mgrSlow = new WindowsConPtySessionManager({
      root,
      endpoint,
      timeoutMs: 300,
      recoveryWaitMs: 60,
      recoveryPollIntervalMs: 20,
      logger,
      recovery: { recover: async () => triggeredAttempt, lastAttempt: () => triggeredAttempt },
    })
    await expect(mgrSlow.createInternal({ name: 'chat-slow', cwd: root, command: ['node'] })).rejects.toThrow(
      /正在自动恢复，请稍后重试/,
    )
  })
})
