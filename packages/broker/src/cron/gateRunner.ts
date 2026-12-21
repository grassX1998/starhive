import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { computeDirFingerprint } from '../chat/storage/nonGitSnapshot.js'
import { homedir } from 'node:os'

import type { CronJob } from '@starhive/protocol'

import { assertPathAllowed, defaultSensitiveRoots } from '../shared/sensitivePaths.js'

export interface GateCheckResult {
  pass: boolean
  reason: string
  headSha?: string
  recentChanges?: string
  gateCommandOutput?: string
}

const SENSITIVE_ENV_RE =
  /(KEY|TOKEN|SECRET|PASSWORD|PASS|CREDENTIAL|AUTH|COOKIE|PRIVATE|MAGPIE)/i

export function buildSanitizedGateEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {}
  for (const [k, v] of Object.entries(process.env)) {
    if (v === undefined) continue
    if (SENSITIVE_ENV_RE.test(k)) continue
    env[k] = v
  }
  return env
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

/**
 * 优先解析并轻量刷新远端基线分支（origin/HEAD -> origin/main -> origin/master -> @{u} -> HEAD），
 * 避免主工作区停留在旧特性分支或本地 HEAD 长期陈旧导致锁死旧提交或丢失 recentChanges；
 * 无远端或离线时优雅回退到本地已有 ref 或 HEAD。
 */
export async function resolveGitBaseline(
  cwd: string,
  safeEnv: NodeJS.ProcessEnv,
  signal?: AbortSignal,
): Promise<{ aborted?: boolean; headSha?: string; baselineRef: string }> {
  let remoteRef: string | undefined
  const symRes = await runProcessGroupCmd(
    'git',
    ['symbolic-ref', '--quiet', '--short', 'refs/remotes/origin/HEAD'],
    cwd,
    5_000,
    safeEnv,
    signal,
  )
  if (symRes.aborted) return { aborted: true, baselineRef: 'HEAD' }
  if (symRes.exitCode === 0 && symRes.stdout.trim().length > 0) {
    remoteRef = symRes.stdout.trim()
  }

  if (remoteRef === undefined) {
    for (const candidate of ['origin/main', 'origin/master']) {
      const checkRes = await runProcessGroupCmd(
        'git',
        ['rev-parse', '--verify', '--quiet', `refs/remotes/${candidate}`],
        cwd,
        5_000,
        safeEnv,
        signal,
      )
      if (checkRes.aborted) return { aborted: true, baselineRef: 'HEAD' }
      if (checkRes.exitCode === 0) {
        remoteRef = candidate
        break
      }
    }
  }

  if (remoteRef === undefined) {
    const upRes = await runProcessGroupCmd(
      'git',
      ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}'],
      cwd,
      5_000,
      safeEnv,
      signal,
    )
    if (upRes.aborted) return { aborted: true, baselineRef: 'HEAD' }
    if (upRes.exitCode === 0 && upRes.stdout.trim().length > 0) {
      remoteRef = upRes.stdout.trim()
    }
  }

  if (remoteRef !== undefined) {
    let fetchSucceeded = false
    const slashIdx = remoteRef.indexOf('/')
    if (slashIdx > 0 && slashIdx < remoteRef.length - 1) {
      const remoteName = remoteRef.slice(0, slashIdx)
      const branchName = remoteRef.slice(slashIdx + 1)
      const fetchRes = await runProcessGroupCmd(
        'git',
        ['fetch', '--no-tags', '--quiet', remoteName, branchName],
        cwd,
        10_000,
        { ...safeEnv, GIT_TERMINAL_PROMPT: '0' },
        signal,
      )
      if (fetchRes.aborted) return { aborted: true, baselineRef: remoteRef }
      fetchSucceeded = fetchRes.exitCode === 0
    }
    if (fetchSucceeded) {
      const fetchHeadRes = await runProcessGroupCmd(
        'git',
        ['rev-parse', '--verify', '--quiet', 'FETCH_HEAD^{commit}'],
        cwd,
        5_000,
        safeEnv,
        signal,
      )
      if (fetchHeadRes.aborted) return { aborted: true, baselineRef: remoteRef }
      if (fetchHeadRes.exitCode === 0 && fetchHeadRes.stdout.trim().length > 0) {
        return { headSha: fetchHeadRes.stdout.trim(), baselineRef: remoteRef }
      }
    }
    const remoteShaRes = await runProcessGroupCmd(
      'git',
      ['rev-parse', '--verify', '--quiet', remoteRef],
      cwd,
      5_000,
      safeEnv,
      signal,
    )
    if (remoteShaRes.aborted) return { aborted: true, baselineRef: remoteRef }
    if (remoteShaRes.exitCode === 0 && remoteShaRes.stdout.trim().length > 0) {
      return { headSha: remoteShaRes.stdout.trim(), baselineRef: remoteRef }
    }
  }

  const headRes = await runProcessGroupCmd('git', ['rev-parse', 'HEAD'], cwd, 10_000, safeEnv, signal)
  if (headRes.aborted) return { aborted: true, baselineRef: 'HEAD' }
  return {
    ...(headRes.exitCode === 0 && headRes.stdout.trim().length > 0
      ? { headSha: headRes.stdout.trim() }
      : {}),
    baselineRef: 'HEAD',
  }
}

/**
 * 确定性零 Token 前置门控：
 * - 项目级校验目录存在、检查默认分支 HEAD 变化，并采集变更范围（若 lastHeadSha 失效自动回退 24h）；
 * - 可选执行预检命令（受限非 login shell + 剔除敏感 env + 进程组超时/中止回收）；
 * - 手动 runNow 时项目级/设备级一致放行。
 */
export async function runCronGate(
  job: CronJob,
  options: {
    isManual?: boolean
    homeDir?: string
    brokerRoot?: string
    now?: Date
    signal?: AbortSignal
  } = {},
): Promise<GateCheckResult> {
  const gate = job.gate
  const safeEnv = buildSanitizedGateEnv()
  const { signal } = options

  if (job.scope.kind === 'device') {
    if (gate?.command === undefined) {
      return { pass: true, reason: '设备级定时任务放行' }
    }
    const timeoutMs = gate.timeoutMs ?? 60_000
    const safeCwd = options.homeDir ?? homedir()
    const res = await runProcessGroupCmd(
      process.platform === 'win32' ? 'cmd.exe' : '/bin/sh',
      process.platform === 'win32' ? ['/c', gate.command] : ['-c', gate.command],
      safeCwd,
      timeoutMs,
      safeEnv,
      signal,
    )
    if (res.aborted) {
      return { pass: false, reason: '前置门控已中止' }
    }
    const triggerOn = gate.commandTriggerOn ?? 'non_zero'
    const matched = triggerOn === 'non_zero' ? res.exitCode !== 0 : res.exitCode === 0
    const output = `${res.stdout}\n${res.stderr}`.trim().slice(0, 4000)
    const pass = options.isManual === true ? true : matched
    const reason = pass
      ? `设备预检通过（exitCode=${res.exitCode}${options.isManual ? ', manual' : ''}）`
      : `设备预检未命中触发条件（exitCode=${res.exitCode}），跳过（0 Token）`
    return {
      pass,
      reason,
      ...(output.length > 0 ? { gateCommandOutput: output } : {}),
    }
  }

  const cwd = job.scope.projectPath
  if (!existsSync(cwd)) {
    throw new Error(`项目目录不存在：${cwd}`)
  }

  const baseline = await resolveGitBaseline(cwd, safeEnv, signal)
  if (baseline.aborted) return { pass: false, reason: '前置门控已中止' }
  let headSha = baseline.headSha
  const baselineRef = baseline.baselineRef

  // Phase 2：非 Git 目录支持目录文件指纹变更门禁（复用 lastHeadSha 存储 dir:<sha>）
  let dirUnchanged = false
  let dirFp: string | null = null
  if (headSha === undefined && gate?.requireDirChangesSinceLastRun === true) {
    dirFp = await computeDirFingerprint(cwd).catch(() => null)
    if (dirFp !== null) {
      headSha = `dir:${dirFp}`
      if (!options.isManual && job.lastHeadSha !== undefined && headSha === job.lastHeadSha) {
        dirUnchanged = true
      }
    }
  }

  const requireGitChanges = gate?.requireGitChangesSinceLastRun ?? true
  const hasGitChanges =
    headSha !== undefined && (job.lastHeadSha === undefined || headSha !== job.lastHeadSha)
  const gitUnchanged =
    !options.isManual && requireGitChanges && headSha !== undefined && !dirUnchanged && !hasGitChanges

  if (dirUnchanged || gitUnchanged) {
    const baseSkip = dirUnchanged
      ? `自上次成功运行以来目录文件无变化（${(dirFp ?? '').slice(0, 8)}）`
      : `自上次成功运行以来仓库无新提交（${baselineRef}=${headSha!.slice(0, 8)}）`
    return {
      pass: false,
      reason: `${baseSkip}，跳过（0 Token）`,
      ...(headSha !== undefined ? { headSha } : {}),
    }
  }

  let recentChanges: string | undefined
  if (headSha !== undefined && !headSha.startsWith('dir:') && !gitUnchanged) {
    let logRes =
      job.lastHeadSha !== undefined && !job.lastHeadSha.startsWith('dir:') && job.lastHeadSha !== headSha
        ? await runProcessGroupCmd(
            'git',
            ['log', '--stat', '-n', '20', `${job.lastHeadSha}..${headSha}`],
            cwd,
            15_000,
            safeEnv,
            signal,
          )
        : { exitCode: 1, stdout: '', stderr: '' }
    if (logRes.aborted) return { pass: false, reason: '前置门控已中止' }
    // 若 lastHeadSha 缺失、无新提交或因 rebase/gc 失效，基于远端基线回退采集最近 24h 提交日志
    if (logRes.exitCode !== 0) {
      logRes = await runProcessGroupCmd(
        'git',
        ['log', '--stat', '-n', '10', '--since=24 hours ago', headSha],
        cwd,
        15_000,
        safeEnv,
        signal,
      )
      if (logRes.aborted) return { pass: false, reason: '前置门控已中止' }
    }
    if (logRes.exitCode === 0 && logRes.stdout.trim().length > 0) {
      recentChanges = logRes.stdout.trim().slice(0, 4000)
    }
  }

  if (gate?.command !== undefined) {
    const timeoutMs = gate.timeoutMs ?? 60_000
    const cmdRes = await runProcessGroupCmd(
      process.platform === 'win32' ? 'cmd.exe' : '/bin/sh',
      process.platform === 'win32' ? ['/c', gate.command] : ['-c', gate.command],
      cwd,
      timeoutMs,
      safeEnv,
      signal,
    )
    if (cmdRes.aborted) return { pass: false, reason: '前置门控已中止' }
    const triggerOn = gate.commandTriggerOn ?? 'non_zero'
    const matched = triggerOn === 'non_zero' ? cmdRes.exitCode !== 0 : cmdRes.exitCode === 0
    const output = `${cmdRes.stdout}\n${cmdRes.stderr}`.trim().slice(0, 4000)
    if (!matched && !options.isManual) {
      return {
        pass: false,
        reason: `预检命令未命中异常信号（exitCode=${cmdRes.exitCode}），跳过（0 Token）`,
        ...(headSha !== undefined ? { headSha } : {}),
        ...(recentChanges !== undefined ? { recentChanges } : {}),
        ...(output.length > 0 ? { gateCommandOutput: output } : {}),
      }
    }
    return {
      pass: true,
      reason: `前置门控通过（exitCode=${cmdRes.exitCode}）`,
      ...(headSha !== undefined ? { headSha } : {}),
      ...(recentChanges !== undefined ? { recentChanges } : {}),
      ...(output.length > 0 ? { gateCommandOutput: output } : {}),
    }
  }

  let passReason = '前置门控通过'
  if (headSha !== undefined) {
    if (hasGitChanges) {
      passReason = `检测到代码变更（${baselineRef}=${headSha.slice(0, 8)}）`
    } else if (options.isManual === true) {
      passReason = `自上次成功运行以来无新提交（${baselineRef}=${headSha.slice(0, 8)}），手动触发放行`
    } else {
      passReason = `自上次成功运行以来无新提交（未启用代码变更门禁，按定时必跑策略放行，${baselineRef}=${headSha.slice(0, 8)}）`
    }
  }

  return {
    pass: true,
    reason: passReason,
    ...(headSha !== undefined ? { headSha } : {}),
    ...(recentChanges !== undefined ? { recentChanges } : {}),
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
