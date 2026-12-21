import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { runSetupScript } from './taskSetupRunner.js'

const dirs: string[] = []

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'starhive-setup-runner-'))
  dirs.push(dir)
  return dir
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

afterEach(async () => {
  for (const dir of dirs.splice(0)) {
    await rm(dir, { recursive: true, force: true })
  }
})

describe('runSetupScript', () => {
  it('主 shell 退出但后台孙进程占管道时，超时能立即返回并清理孙进程', async () => {
    const dir = await makeTempDir()
    const pidFile = join(dir, 'grandchild.pid')
    const ac = new AbortController()

    const startedAt = Date.now()
    const result = await runSetupScript({
      command: `sleep 60 & echo $! > "${pidFile}"; echo started`,
      cwd: dir,
      env: { ...process.env, SHELL: '/bin/sh' },
      timeoutMs: 300,
      signal: ac.signal,
      onChild: () => undefined,
      onTail: () => undefined,
    })
    const elapsed = Date.now() - startedAt

    expect(result.ok).toBe(false)
    expect(result.timedOut).toBe(true)
    expect(result.aborted).toBe(false)
    expect(elapsed).toBeLessThan(3_000)

    const grandchildPid = Number.parseInt((await readFile(pidFile, 'utf8')).trim(), 10)
    expect(Number.isInteger(grandchildPid)).toBe(true)
    await new Promise(resolve => setTimeout(resolve, 100))
    expect(isPidAlive(grandchildPid)).toBe(false)
  })

  it('主 shell 退出但后台孙进程占管道时，abort 能立即返回并清理孙进程', async () => {
    const dir = await makeTempDir()
    const pidFile = join(dir, 'grandchild-abort.pid')
    const ac = new AbortController()

    setTimeout(() => ac.abort(), 200)
    const startedAt = Date.now()
    const result = await runSetupScript({
      command: `sleep 60 & echo $! > "${pidFile}"; echo ready`,
      cwd: dir,
      env: { ...process.env, SHELL: '/bin/sh' },
      timeoutMs: 10_000,
      signal: ac.signal,
      onChild: () => undefined,
      onTail: () => undefined,
    })
    const elapsed = Date.now() - startedAt

    expect(result.ok).toBe(false)
    expect(result.aborted).toBe(true)
    expect(result.timedOut).toBe(false)
    expect(elapsed).toBeLessThan(3_000)

    const grandchildPid = Number.parseInt((await readFile(pidFile, 'utf8')).trim(), 10)
    expect(Number.isInteger(grandchildPid)).toBe(true)
    await new Promise(resolve => setTimeout(resolve, 100))
    expect(isPidAlive(grandchildPid)).toBe(false)
  })

  it('执行 setupCommand 前自动脱敏敏感环境变量并保留常规变量', async () => {
    const dir = await makeTempDir()
    const outFile = join(dir, 'env-check.txt')
    const ac = new AbortController()

    const result = await runSetupScript({
      command: `printf 'SAFE=%s|TOKEN=%s|SECRET=%s|KEY=%s|PASS=%s|AUTH=%s' "$STARHIVE_SAFE_FLAG" "$GITHUB_TOKEN" "$APP_SECRET" "$API_KEY" "$DB_PASSWORD" "$CUSTOM_AUTH" > "${outFile}"`,
      cwd: dir,
      env: {
        ...process.env,
        SHELL: '/bin/sh',
        STARHIVE_SAFE_FLAG: 'visible',
        GITHUB_TOKEN: 'ghp_should_not_leak',
        APP_SECRET: 'sec_should_not_leak',
        API_KEY: 'key_should_not_leak',
        DB_PASSWORD: 'pwd_should_not_leak',
        CUSTOM_AUTH: 'auth_should_not_leak',
      },
      timeoutMs: 5_000,
      signal: ac.signal,
      onChild: () => undefined,
      onTail: () => undefined,
    })

    expect(result.ok).toBe(true)
    const content = await readFile(outFile, 'utf8')
    expect(content).toBe('SAFE=visible|TOKEN=|SECRET=|KEY=|PASS=|AUTH=')
  })
})
