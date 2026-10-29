import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { CommandRunner } from './command-runner.js'

const homes: string[] = []

afterEach(() => {
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true })
})

function workdir(): string {
  const home = mkdtempSync(join(tmpdir(), 'starhive-node-exec-cmd-'))
  homes.push(home)
  return home
}

function runner(script: string, overrides: { killTimeoutMs?: number; confirmTimeoutMs?: number } = {}): CommandRunner {
  return new CommandRunner(
    { command: process.execPath, args: ['-e', script], cwd: workdir() },
    {
      killTimeoutMs: overrides.killTimeoutMs ?? 50,
      confirmTimeoutMs: overrides.confirmTimeoutMs ?? 2_000,
      maxOutputBytes: 4_096,
    },
  )
}

describe('CommandRunner supervision', () => {
  it('captures exit code and bounded stdout', async () => {
    const subject = runner('process.stdout.write("hello"); process.exit(0)')
    const exit = await subject.start()
    expect(exit).toMatchObject({ exitCode: 0, signal: null, confirmed: true, stdout: 'hello' })
  })

  it('reports non-zero exit and stderr', async () => {
    const subject = runner('process.stderr.write("boom"); process.exit(9)')
    const exit = await subject.start()
    expect(exit).toMatchObject({ exitCode: 9, confirmed: true, stderr: 'boom' })
  })

  it('escalates SIGTERM to SIGKILL and confirms the supervised exit', async () => {
    const subject = runner(
      "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000)",
      { killTimeoutMs: 50, confirmTimeoutMs: 2_000 },
    )
    const running = subject.start()
    await new Promise((resolve) => setTimeout(resolve, 100))

    const exit = await subject.cancel()
    expect(exit?.confirmed).toBe(true)
    expect(exit?.signal).toBe('SIGKILL')
    await running
  })

  it('returns undefined when no process was ever started', async () => {
    const subject = runner('process.exit(0)')
    expect(await subject.cancel()).toBeUndefined()
  })
})
