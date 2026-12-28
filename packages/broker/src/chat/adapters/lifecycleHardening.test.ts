import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { createAgyAdapter } from './agy.js'
import { createCodexAdapter } from './codex.js'
import { createDshAdapter } from './dsh.js'
import { createOmoAdapter } from './omo.js'
import { createOpenCodeAdapter } from './opencode.js'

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

  it.skipIf(process.platform === 'win32').each([
    ['agy', () => createAgyAdapter()],
    ['codex', () => createCodexAdapter()],
    ['dsh', () => createDshAdapter()],
    ['omo', () => createOmoAdapter()],
    ['opencode', () => createOpenCodeAdapter()],
  ] as const)(
    '%s adapter cleans up detached POSIX process group on abnormal child exit',
    async (engine, factory) => {
      const dir = await makeTempDir(`starhive-${engine}-pgroup-`)
      const pidFile = join(dir, 'grandchild.pid')
      const fakeBin = join(dir, `fake-${engine}-crash.mjs`)
      await writeFile(
        fakeBin,
        `#!/usr/bin/env node
import { spawn } from 'node:child_process'
import { writeFileSync } from 'node:fs'
const gc = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' })
writeFileSync(${JSON.stringify(pidFile)}, String(gc.pid), 'utf8')
gc.unref()
setTimeout(() => process.exit(1), 30)
`,
        { mode: 0o755 },
      )

      const adapter = factory()
      await expect(
        adapter.start({
          chatId: `chat-${engine}-pgroup`,
          cwd: dir,
          mode: engine === 'opencode' ? 'build' : 'full-access',
          signal: new AbortController().signal,
          runtime: {
            engine,
            binPath: fakeBin,
            configDir: dir,
            env: {},
            version: '1.0.0',
            configRev: 0,
          },
        }),
      ).rejects.toThrow()

      const grandchildPid = Number((await readFile(pidFile, 'utf8')).trim())
      expect(Number.isInteger(grandchildPid) && grandchildPid > 0).toBe(true)

      const deadline = Date.now() + 3_000
      let alive = true
      while (Date.now() < deadline) {
        try {
          process.kill(grandchildPid, 0)
          await new Promise(resolve => setTimeout(resolve, 40))
        } catch {
          alive = false
          break
        }
      }
      if (alive) {
        try { process.kill(grandchildPid, 'SIGKILL') } catch { /* ignore */ }
      }
      expect(alive).toBe(false)
      await adapter.close()
    },
  )
})
