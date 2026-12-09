import { spawn } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { createAgyAdapter } from './agy.js'
import { createClaudeAdapter } from './claude.js'
import { createCodexAdapter } from './codex.js'

const dirs: string[] = []

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  dirs.push(dir)
  return dir
}

afterEach(async () => {
  for (const dir of dirs.splice(0)) {
    await rm(dir, { recursive: true, force: true })
  }
})

describe('adapter lifecycle hardening', () => {
  it('claude adapter handles stdin EPIPE when child exits immediately without uncaughtException', async () => {
    const dir = await makeTempDir('starhive-claude-epipe-')
    const uncaught: Error[] = []
    const onUncaught = (error: Error): void => {
      uncaught.push(error)
    }
    process.on('uncaughtException', onUncaught)

    try {
      const adapter = createClaudeAdapter({
        spawn: () =>
          spawn(process.execPath, ['-e', 'process.exit(0)'], {
            cwd: dir,
            stdio: ['pipe', 'pipe', 'pipe'],
          }),
      })
      const ac = new AbortController()
      await adapter.start({
        chatId: 'chat-epipe',
        cwd: dir,
        mode: 'default',
        signal: ac.signal,
        runtime: {
          engine: 'claude',
          binPath: process.execPath,
          configDir: dir,
          env: {},
          version: '1.0.0',
          configRev: 0,
        },
      })
      // 等待子进程退出后向 stdin 写入，确保不会冒出未捕获 EPIPE。
      await new Promise(resolve => setTimeout(resolve, 150))
      await adapter.send({ text: 'hello' }).catch(() => undefined)
      await new Promise(resolve => setTimeout(resolve, 100))
      const p1 = adapter.close()
      const p2 = adapter.close()
      expect(p1).toBe(p2)
      await p1
      expect(uncaught).toEqual([])
    } finally {
      process.off('uncaughtException', onUncaught)
    }
  })

  it('codex adapter handles stdin EPIPE when child exits immediately without uncaughtException', async () => {
    const dir = await makeTempDir('starhive-codex-epipe-')
    const fakeBin = join(dir, 'fake-codex.mjs')
    await writeFile(fakeBin, '#!/usr/bin/env node\nprocess.exit(0)\n', { mode: 0o755 })

    const uncaught: Error[] = []
    const onUncaught = (error: Error): void => {
      uncaught.push(error)
    }
    process.on('uncaughtException', onUncaught)

    try {
      const adapter = createCodexAdapter()
      const ac = new AbortController()
      await expect(
        adapter.start({
          chatId: 'chat-codex-epipe',
          cwd: dir,
          mode: 'full-access',
          signal: ac.signal,
          runtime: {
            engine: 'codex',
            binPath: fakeBin,
            configDir: dir,
            env: {},
            version: '1.0.0',
            configRev: 0,
          },
        }),
      ).rejects.toThrow()
      await new Promise(resolve => setTimeout(resolve, 100))
      const p1 = adapter.close()
      const p2 = adapter.close()
      expect(p1).toBe(p2)
      await p1
      expect(uncaught).toEqual([])
    } finally {
      process.off('uncaughtException', onUncaught)
    }
  })

  it('agy adapter deduplicates concurrent close() calls', async () => {
    const adapter = createAgyAdapter()
    const p1 = adapter.close()
    const p2 = adapter.close()
    expect(p1).toBe(p2)
    await p1
  })
})
