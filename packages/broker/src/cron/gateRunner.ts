import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'

import type { CronJob } from '@starhive/protocol'

export interface GateCheckResult {
  pass: boolean
  reason: string
  headSha?: string
  recentChanges?: string
  gateCommandOutput?: string
}

const SENSITIVE_ENV_RE =
  /(KEY|TOKEN|SECRET|PASSWORD|PASS|CREDENTIAL|AUTH|COOKIE|PRIVATE|MAGPIE)/i

function buildSanitizedGateEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {}
  for (const [k, v] of Object.entries(process.env)) {
    if (v === undefined) continue
    if (SENSITIVE_ENV_RE.test(k)) continue
    env[k] = v
  }
  return env
}

/** 独立进程组执行受限命令，超时时杀死整组子进程防止孤儿常驻。 */
function runProcessGroupCmd(
  bin: string,
  args: string[],
  cwd: string,
  timeoutMs: number,
  env: NodeJS.ProcessEnv,
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  return new Promise(resolve => {
    const isPosix = process.platform !== 'win32'
    const child = spawn(bin, args, {
      cwd,
      env,
      detached: isPosix,
      stdio: ['ignore', 'pipe', 'pipe'],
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
    const finish = (exitCode: number): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve({ exitCode, stdout, stderr })
    }

    const timer = setTimeout(() => {
      try {
        if (isPosix && child.pid !== undefined) {
          process.kill(-child.pid, 'SIGKILL')
        } else {
          child.kill('SIGKILL')
        }
      } catch {
        // 进程可能已退出
      }
      stderr += `\n[gate timeout after ${timeoutMs}ms]`
      finish(124)
    }, timeoutMs)

    child.on('error', err => {
      stderr += err.message
      finish(1)
    })
    child.on('close', code => finish(code ?? 1))
  })
}

/**
 * 确定性零 Token 前置门控：
 * - 项目级校验目录存在、检查默认分支 HEAD 变化，并采集变更范围（若 lastHeadSha 失效自动回退 24h）；
 * - 可选执行预检命令（受限非 login shell + 剔除敏感 env + 进程组超时回收）；
 * - 手动 runNow 时项目级/设备级一致放行。
 */
export async function runCronGate(
  job: CronJob,
  options: { isManual?: boolean; homeDir?: string } = {},
): Promise<GateCheckResult> {
  const gate = job.gate
  const safeEnv = buildSanitizedGateEnv()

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
    )
    const triggerOn = gate.commandTriggerOn ?? 'non_zero'
    const matched = triggerOn === 'non_zero' ? res.exitCode !== 0 : res.exitCode === 0
    const output = `${res.stdout}\n${res.stderr}`.trim().slice(0, 4000)
    const pass = options.isManual === true ? true : matched
    return {
      pass,
      reason: pass
        ? `设备预检通过（exitCode=${res.exitCode}${options.isManual ? ', manual' : ''}）`
        : `设备预检未命中触发条件（exitCode=${res.exitCode}），跳过（0 Token）`,
      ...(output.length > 0 ? { gateCommandOutput: output } : {}),
    }
  }

  const cwd = job.scope.projectPath
  if (!existsSync(cwd)) {
    throw new Error(`项目目录不存在：${cwd}`)
  }

  const headRes = await runProcessGroupCmd('git', ['rev-parse', 'HEAD'], cwd, 10_000, safeEnv)
  const headSha = headRes.exitCode === 0 ? headRes.stdout.trim() : undefined

  const requireGitChanges = gate?.requireGitChangesSinceLastRun ?? true
  if (
    !options.isManual &&
    requireGitChanges &&
    headSha !== undefined &&
    job.lastHeadSha !== undefined &&
    headSha === job.lastHeadSha
  ) {
    return {
      pass: false,
      reason: `自上次成功巡检以来仓库无新提交（HEAD=${headSha.slice(0, 8)}），跳过（0 Token）`,
      headSha,
    }
  }

  let recentChanges: string | undefined
  if (headSha !== undefined) {
    let logRes =
      job.lastHeadSha !== undefined && job.lastHeadSha !== headSha
        ? await runProcessGroupCmd(
            'git',
            ['log', '--stat', '-n', '20', `${job.lastHeadSha}..${headSha}`],
            cwd,
            15_000,
            safeEnv,
          )
        : { exitCode: 1, stdout: '', stderr: '' }
    // 若 lastHeadSha 因 rebase/gc 失效，自动回退最近 24h 提交日志
    if (logRes.exitCode !== 0) {
      logRes = await runProcessGroupCmd(
        'git',
        ['log', '--stat', '-n', '10', '--since=24 hours ago'],
        cwd,
        15_000,
        safeEnv,
      )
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
    )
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

  return {
    pass: true,
    reason: headSha !== undefined ? `检测到代码变更（HEAD=${headSha.slice(0, 8)}）` : '前置门控通过',
    ...(headSha !== undefined ? { headSha } : {}),
    ...(recentChanges !== undefined ? { recentChanges } : {}),
  }
}
