import { mkdir, mkdtemp, readFile, rm, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

import { BROKER_FEATURES, type BrokerEvtBody, type BrokerRequestFrame } from '@starhive/protocol'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { runSanitizedShellCheck } from './cron/gateRunner.js'
import { buildSanitizedExecEnv, createExecManager, type ExecManager } from './exec.js'
import { silentLogger } from './log.js'
import { dispatchBrokerRequest } from './rpc/router.js'
import { isProcessGroupAlive, shellQuote, waitFor } from './test-helpers.js'

interface Harness {
  manager: ExecManager
  outputs: BrokerEvtBody<'exec.output'>[]
  exits: BrokerEvtBody<'exec.exit'>[]
  waitExit: (timeoutMs?: number) => Promise<BrokerEvtBody<'exec.exit'>>
  stdoutText: () => string
}

const managers: ExecManager[] = []
const roots: string[] = []
const trackedPgids: number[] = []

function createHarness(maxOutputBytes?: number): Harness {
  const outputs: BrokerEvtBody<'exec.output'>[] = []
  const exits: BrokerEvtBody<'exec.exit'>[] = []
  const manager = createExecManager({
    send: {
      output: body => outputs.push(body),
      exit: body => exits.push(body),
    },
    ...(maxOutputBytes !== undefined ? { maxOutputBytes } : {}),
    killGraceMs: 50,
    logger: silentLogger,
  })
  managers.push(manager)
  return {
    manager,
    outputs,
    exits,
    waitExit: timeoutMs =>
      waitFor(() => exits[0], timeoutMs ?? 5_000, 'exec exit'),
    stdoutText: () =>
      outputs
        .filter(output => output.stream === 'stdout')
        .map(output => output.data)
        .join(''),
  }
}

async function newRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'starhive-broker-exec-'))
  roots.push(root)
  return root
}

afterEach(async () => {
  const activeManagers = managers.splice(0)
  for (const manager of activeManagers) manager.killAll('killed')
  if (activeManagers.length > 0) {
    await waitFor(
      () => activeManagers.every(manager => manager.activeCount() === 0),
      2_000,
      'exec managers drained',
    ).catch(() => undefined)
  }
  const remainingActive = activeManagers.reduce((sum, manager) => sum + manager.activeCount(), 0)
  const alivePgids = trackedPgids.splice(0).filter(pgid => isProcessGroupAlive(pgid))
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true })
  expect(remainingActive).toBe(0)
  expect(alivePgids).toEqual([])
})

describe('ExecManager', () => {
  it('echo hi → stdout hi、exit 0、reason exited', async () => {
    const harness = createHarness()
    harness.manager.start({ execId: 'echo', cmd: 'echo hi' })

    const exit = await harness.waitExit()
    expect(exit).toEqual({ execId: 'echo', code: 0, signal: null, reason: 'exited' })
    expect(harness.stdoutText()).toBe('hi\n')
  })

  it('timeout 杀进程组并标记 reason=timeout', async () => {
    const root = await newRoot()
    const pgidFile = join(root, 'timeout.pgid')
    const harness = createHarness()
    harness.manager.start({
      execId: 'timeout',
      cmd: `echo $$ > ${shellQuote(pgidFile)}; exec sleep 30`,
      timeoutMs: 1_500,
    })

    const pgid = await waitFor(
      async () => {
        try {
          const parsed = Number.parseInt((await readFile(pgidFile, 'utf8')).trim(), 10)
          return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : undefined
        } catch {
          return undefined
        }
      },
      4_000,
      'exec pgid',
    )
    trackedPgids.push(pgid)

    const exit = await harness.waitExit(5_000)
    expect(exit.reason).toBe('timeout')
    expect(exit.code).toBeNull()
    expect(exit.signal).not.toBeNull()

    await waitFor(() => !isProcessGroupAlive(pgid), 4_000, 'process group exit')
  }, 10_000)

  it('exec.kill 杀进程组并标记 reason=killed', async () => {
    const harness = createHarness()
    harness.manager.start({ execId: 'kill', cmd: 'exec sleep 30' })

    expect(harness.manager.kill('kill')).toBe(true)
    expect(harness.manager.kill('kill')).toBe(false)

    const exit = await harness.waitExit()
    expect(exit.reason).toBe('killed')
    expect(exit.code).toBeNull()
    expect(exit.signal).not.toBeNull()
  })

  it('输出超过上限后截断并标记 truncated', async () => {
    const harness = createHarness(10)
    harness.manager.start({ execId: 'truncate', cmd: "printf '0123456789ABCDEFGHIJ'" })

    const exit = await harness.waitExit()
    expect(exit.reason).toBe('exited')
    expect(harness.stdoutText()).toBe('0123456789')
    expect(harness.outputs.some(output => output.truncated === true)).toBe(true)
  })

  it('恰好到达上限后仍有输出时补发 truncated 标记', async () => {
    const harness = createHarness(10)
    harness.manager.start({
      execId: 'truncate-late',
      cmd: "printf '0123456789'; sleep 0.05; printf 'XYZ'",
    })

    await harness.waitExit()
    expect(harness.stdoutText()).toBe('0123456789')
    expect(harness.outputs.some(output => output.truncated === true)).toBe(true)
  })

  it('spawn 失败（不存在的 cwd）时立即清理 activeCount 并补发 exec.exit(reason=error)', async () => {
    const harness = createHarness()
    const missingCwd = join(tmpdir(), `starhive-missing-cwd-${Date.now()}-${Math.random().toString(36).slice(2)}`)
    harness.manager.start({ execId: 'bad-cwd', cmd: 'echo hi', cwd: missingCwd })

    const exit = await harness.waitExit(3_000)
    expect(exit).toEqual({ execId: 'bad-cwd', code: null, signal: null, reason: 'error' })
    expect(harness.manager.activeCount()).toBe(0)
    expect(harness.manager.has('bad-cwd')).toBe(false)
    expect(harness.exits).toHaveLength(1)
  })

  it('strips broker internal sensitive env vars while preserving standard env and explicit input.env', () => {
    const sanitized = buildSanitizedExecEnv(
      {
        PATH: '/usr/bin',
        HOME: '/home/tester',
        SSH_AUTH_SOCK: '/tmp/ssh-agent.sock',
        STARHIVE_ADMIN_TOKEN: 'secret-admin',
        STARHIVE_DEVICE_SECRET: 'secret-device',
        STARHIVE_SUDO_BRIDGE_TOKEN: 'secret-sudo',
        STARHIVE_TASK_TOKEN: 'secret-task',
        STARHIVE_PROVIDER_KEY_OPENAI: 'sk-provider',
        HEADSCALE_API_KEY: 'hs-key',
        GITHUB_TOKEN: 'ghp-secret',
      },
      { GITHUB_TOKEN: 'explicit-override', CUSTOM_FLAG: '1' },
    )
    expect(sanitized.PATH).toBe('/usr/bin')
    expect(sanitized.HOME).toBe('/home/tester')
    expect(sanitized.SSH_AUTH_SOCK).toBe('/tmp/ssh-agent.sock')
    expect(sanitized.STARHIVE_ADMIN_TOKEN).toBeUndefined()
    expect(sanitized.STARHIVE_DEVICE_SECRET).toBeUndefined()
    expect(sanitized.STARHIVE_SUDO_BRIDGE_TOKEN).toBeUndefined()
    expect(sanitized.STARHIVE_TASK_TOKEN).toBeUndefined()
    expect(sanitized.STARHIVE_PROVIDER_KEY_OPENAI).toBeUndefined()
    expect(sanitized.HEADSCALE_API_KEY).toBeUndefined()
    expect(sanitized.GITHUB_TOKEN).toBe('explicit-override')
    expect(sanitized.CUSTOM_FLAG).toBe('1')
  })

  it('rejects exec.start, flow.remoteCheck and session.create when cwd targets sensitive dirs or symlink to state', async () => {
    const base = await mkdtemp(join(tmpdir(), 'starhive-exec-guard-'))
    roots.push(base)
    const homeDir = join(base, 'home')
    const stateDir = join(base, 'broker', 'state')
    const stateSub = join(stateDir, 'workspace')
    const netDir = join(homeDir, '.local', 'share', 'starhive-net')
    await mkdir(homeDir, { recursive: true })
    await mkdir(stateSub, { recursive: true })
    await mkdir(netDir, { recursive: true })
    const symToState = join(homeDir, 'link-to-state')
    await symlink(stateDir, symToState)

    const startMock = vi.fn()
    const tmuxCreateMock = vi.fn()
    const ctx = {
      home: homeDir,
      deniedRoots: [stateDir],
      negotiated: BROKER_FEATURES,
      exec: { has: () => false, start: startMock },
      tmux: { create: tmuxCreateMock },
      resolveCwd: (cwd: string) => resolve(cwd),
    } as unknown as Parameters<typeof dispatchBrokerRequest>[1]

    for (const badCwd of [stateDir, stateSub, netDir, symToState]) {
      const execFrame: BrokerRequestFrame = {
        t: 'req',
        id: 'exec-guard-1',
        op: 'exec.start',
        body: { execId: 'e1', cmd: 'pwd', cwd: badCwd },
      }
      await expect(dispatchBrokerRequest(execFrame, ctx)).rejects.toMatchObject({
        code: 'UNAUTHORIZED',
      })

      const checkFrame: BrokerRequestFrame = {
        t: 'req',
        id: 'flow-guard-1',
        op: 'flow.remoteCheck',
        body: { command: 'pwd', cwd: badCwd },
      }
      await expect(dispatchBrokerRequest(checkFrame, ctx)).rejects.toMatchObject({
        code: 'UNAUTHORIZED',
      })

      const sessionFrame: BrokerRequestFrame = {
        t: 'req',
        id: 'session-guard-1',
        op: 'session.create',
        body: { kind: 'shell', cwd: badCwd },
      }
      await expect(dispatchBrokerRequest(sessionFrame, ctx)).rejects.toMatchObject({
        code: 'UNAUTHORIZED',
      })

      await expect(
        runSanitizedShellCheck({ command: 'pwd', cwd: badCwd, home: homeDir, deniedRoots: [stateDir] }),
      ).rejects.toMatchObject({ code: 'UNAUTHORIZED' })
    }
    expect(startMock).not.toHaveBeenCalled()
    expect(tmuxCreateMock).not.toHaveBeenCalled()
  })
})
