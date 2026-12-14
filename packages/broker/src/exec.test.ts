import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import type { BrokerEvtBody } from '@starhive/protocol'
import { afterEach, describe, expect, it } from 'vitest'

import { createExecManager, type ExecManager } from './exec.js'
import { silentLogger } from './log.js'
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
  for (const manager of managers.splice(0)) manager.killAll('killed')
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true })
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
})
