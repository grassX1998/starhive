import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'

import { buildGitEnv, buildSafeGitArgs, collectRepoDriverDisableArgs } from '../git/env.js'
import { isValidGitRefName } from '../git/worktree.js'
import { sanitizeSubprocessEnv } from '../shared/sanitizeEnv.js'
import { assertPathAllowed, defaultSensitiveRoots } from '../shared/sensitivePaths.js'

export function buildSanitizedGateEnv(
  source: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const sanitized = sanitizeSubprocessEnv(source)
  for (const key of Object.keys(sanitized)) {
    if (/^GIT_/i.test(key) || /^SSH_ASKPASS(?:_REQUIRE)?$/i.test(key)) {
      delete sanitized[key]
    }
  }
  return sanitized
}

/** 校验并拆分远端基线引用（`<remote>/<branch>`），拒绝以 `-` 开头或非法 Git 引用名。 */
export function parseSafeRemoteRef(
  raw: string,
): { remoteRef: string; remoteName: string; branchName: string } | null {
  const remoteRef = raw.trim()
  if (!isValidGitRefName(remoteRef)) return null
  const slashIdx = remoteRef.indexOf('/')
  if (slashIdx <= 0 || slashIdx >= remoteRef.length - 1) return null
  const remoteName = remoteRef.slice(0, slashIdx)
  const branchName = remoteRef.slice(slashIdx + 1)
  if (!isValidGitRefName(remoteName) || !isValidGitRefName(branchName)) return null
  return { remoteRef, remoteName, branchName }
}

function killProcessTree(child: ReturnType<typeof spawn>, isPosix: boolean): void {
  try {
    if (isPosix && child.pid !== undefined) {
      process.kill(-child.pid, 'SIGKILL')
    } else if (!isPosix && child.pid !== undefined) {
      const killer = spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], {
        stdio: 'ignore',
        windowsHide: true,
      })
      killer.unref()
      child.kill('SIGKILL')
    } else {
      child.kill('SIGKILL')
    }
  } catch {
    // 进程可能已退出
  }
}

/** 独立进程组执行受限命令，超时或外部 AbortSignal 触发时杀死整组子进程防止孤儿常驻。 */
function runProcessGroupCmd(
  bin: string,
  args: string[],
  cwd: string,
  timeoutMs: number,
  env: NodeJS.ProcessEnv,
  signal?: AbortSignal,
): Promise<{ exitCode: number; stdout: string; stderr: string; aborted?: boolean }> {
  if (signal?.aborted) {
    return Promise.resolve({ exitCode: 130, stdout: '', stderr: '[gate aborted]', aborted: true })
  }
  return new Promise(resolve => {
    const isPosix = process.platform !== 'win32'
    const child = spawn(bin, args, {
      cwd,
      env,
      detached: isPosix,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    })

    let stdout = ''
    let stderr = ''
    const MAX_CAP = 64 * 1024
    child.stdout?.on('data', (chunk: Buffer) => {
      if (stdout.length < MAX_CAP) stdout += chunk.toString('utf8')
    })
    child.stderr?.on('data', (chunk: Buffer) => {
      if (stderr.length < MAX_CAP) stderr += chunk.toString('utf8')
    })

    let settled = false
    const finish = (exitCode: number, aborted = false): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      resolve({ exitCode, stdout, stderr, ...(aborted ? { aborted: true } : {}) })
    }

    const onAbort = (): void => {
      killProcessTree(child, isPosix)
      stderr += '\n[gate aborted]'
      finish(130, true)
    }
    signal?.addEventListener('abort', onAbort, { once: true })

    const timer = setTimeout(() => {
      killProcessTree(child, isPosix)
      stderr += `\n[gate timeout after ${timeoutMs}ms]`
      finish(124)
    }, timeoutMs)
    timer.unref?.()

    child.on('error', err => {
      stderr += err.message
      finish(1)
    })
    child.on('close', code => finish(code ?? 1))
  })
}

/** 统一通过防投毒安全配置与洁净 Git 环境执行 git 子进程。 */
async function runSafeGitCmd(
  args: readonly string[],
  cwd: string,
  timeoutMs: number,
  safeEnv: NodeJS.ProcessEnv,
  signal?: AbortSignal,
  options: { optionalLocks?: boolean; driverDisableArgs?: readonly string[] } = {},
): Promise<{ exitCode: number; stdout: string; stderr: string; aborted?: boolean }> {
  const driverDisableArgs =
    options.driverDisableArgs ?? (await collectRepoDriverDisableArgs(cwd))
  const safeArgs = buildSafeGitArgs(args, driverDisableArgs)
  const gitEnv = buildGitEnv(safeEnv, process.platform, options.optionalLocks ?? true)
  return runProcessGroupCmd('git', safeArgs, cwd, timeoutMs, gitEnv, signal)
}

/**
 * 优先解析并轻量刷新远端基线分支（origin/HEAD -> origin/main -> origin/master -> @{u} -> HEAD），
 * 避免主工作区停留在旧特性分支或本地 HEAD 长期陈旧导致锁死旧提交；
 * 无远端或离线时优雅回退到本地已有 ref 或 HEAD。
 */
export async function resolveGitBaseline(
  cwd: string,
  safeEnv: NodeJS.ProcessEnv,
  signal?: AbortSignal,
): Promise<{ aborted?: boolean; headSha?: string; baselineRef: string }> {
  const driverDisableArgs = await collectRepoDriverDisableArgs(cwd)
  let parsedRemote: { remoteRef: string; remoteName: string; branchName: string } | null = null
  const symRes = await runSafeGitCmd(
    ['symbolic-ref', '--quiet', '--short', 'refs/remotes/origin/HEAD'],
    cwd,
    5_000,
    safeEnv,
    signal,
    { driverDisableArgs },
  )
  if (symRes.aborted) return { aborted: true, baselineRef: 'HEAD' }
  if (symRes.exitCode === 0 && symRes.stdout.trim().length > 0) {
    parsedRemote = parseSafeRemoteRef(symRes.stdout)
  }

  if (parsedRemote === null) {
    for (const candidate of ['origin/main', 'origin/master']) {
      const checkRes = await runSafeGitCmd(
        ['rev-parse', '--verify', '--quiet', `refs/remotes/${candidate}`],
        cwd,
        5_000,
        safeEnv,
        signal,
        { driverDisableArgs },
      )
      if (checkRes.aborted) return { aborted: true, baselineRef: 'HEAD' }
      if (checkRes.exitCode === 0) {
        parsedRemote = parseSafeRemoteRef(candidate)
        break
      }
    }
  }

  if (parsedRemote === null) {
    const upRes = await runSafeGitCmd(
      ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}'],
      cwd,
      5_000,
      safeEnv,
      signal,
      { driverDisableArgs },
    )
    if (upRes.aborted) return { aborted: true, baselineRef: 'HEAD' }
    if (upRes.exitCode === 0 && upRes.stdout.trim().length > 0) {
      parsedRemote = parseSafeRemoteRef(upRes.stdout)
    }
  }

  if (parsedRemote !== null) {
    const { remoteRef, remoteName, branchName } = parsedRemote
    const fetchRes = await runSafeGitCmd(
      ['fetch', '--no-tags', '--quiet', '--', remoteName, branchName],
      cwd,
      10_000,
      safeEnv,
      signal,
      { optionalLocks: false, driverDisableArgs },
    )
    if (fetchRes.aborted) return { aborted: true, baselineRef: remoteRef }
    const fetchSucceeded = fetchRes.exitCode === 0
    if (fetchSucceeded) {
      const fetchHeadRes = await runSafeGitCmd(
        ['rev-parse', '--verify', '--quiet', 'FETCH_HEAD^{commit}'],
        cwd,
        5_000,
        safeEnv,
        signal,
        { driverDisableArgs },
      )
      if (fetchHeadRes.aborted) return { aborted: true, baselineRef: remoteRef }
      if (fetchHeadRes.exitCode === 0 && fetchHeadRes.stdout.trim().length > 0) {
        return { headSha: fetchHeadRes.stdout.trim(), baselineRef: remoteRef }
      }
    }
    const remoteShaRes = await runSafeGitCmd(
      ['rev-parse', '--verify', '--quiet', `refs/remotes/${remoteRef}`],
      cwd,
      5_000,
      safeEnv,
      signal,
      { driverDisableArgs },
    )
    if (remoteShaRes.aborted) return { aborted: true, baselineRef: remoteRef }
    if (remoteShaRes.exitCode === 0 && remoteShaRes.stdout.trim().length > 0) {
      return { headSha: remoteShaRes.stdout.trim(), baselineRef: remoteRef }
    }
  }

  const headRes = await runSafeGitCmd(
    ['rev-parse', '--verify', '--quiet', 'HEAD'],
    cwd,
    10_000,
    safeEnv,
    signal,
    { driverDisableArgs },
  )
  if (headRes.aborted) return { aborted: true, baselineRef: 'HEAD' }
  return {
    ...(headRes.exitCode === 0 && headRes.stdout.trim().length > 0
      ? { headSha: headRes.stdout.trim() }
      : {}),
    baselineRef: 'HEAD',
  }
}

/**
 * 复用于 ScenarioFlow `preflight` / `remote_check` 的零 Token 脱敏命令执行器：
 * 剔除敏感环境变量，在独立进程组中执行并在超时或中止时回收整棵进程树。
 */
export async function runSanitizedShellCheck(options: {
  command: string
  cwd?: string
  timeoutMs?: number
  signal?: AbortSignal
  home?: string
  deniedRoots?: readonly string[]
}): Promise<{ exitCode: number; stdout: string; stderr: string; durationMs: number }> {
  const started = Date.now()
  if (options.cwd !== undefined) {
    await assertPathAllowed(
      options.cwd,
      defaultSensitiveRoots(options.home ?? homedir(), options.deniedRoots),
    )
  }
  const cwd = options.cwd !== undefined && existsSync(options.cwd) ? options.cwd : homedir()
  const timeoutMs = Math.max(1_000, Math.min(options.timeoutMs ?? 60_000, 300_000))
  const safeEnv = buildSanitizedGateEnv()
  const res = await runProcessGroupCmd(
    process.platform === 'win32' ? 'cmd.exe' : '/bin/sh',
    process.platform === 'win32' ? ['/c', options.command] : ['-c', options.command],
    cwd,
    timeoutMs,
    safeEnv,
    options.signal,
  )
  return {
    exitCode: res.exitCode,
    stdout: res.stdout.slice(0, 8000),
    stderr: res.stderr.slice(0, 4000),
    durationMs: Math.max(0, Date.now() - started),
  }
}
