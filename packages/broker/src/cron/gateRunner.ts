import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { computeDirFingerprint } from '../chat/storage/nonGitSnapshot.js'
import { homedir } from 'node:os'

import type { CronJob, HostProposal } from '@starhive/protocol'

import {
  collectSessionTelemetry,
  evaluateAdoptedProposalEffects,
  formatSessionReviewContext,
} from '../sessionReview/collector.js'
import { brokerDiagBuffer, type BrokerDiagRingBuffer } from '../sessionReview/diagBuffer.js'

export interface GateCheckResult {
  pass: boolean
  reason: string
  headSha?: string
  recentChanges?: string
  gateCommandOutput?: string
  sessionReviewContext?: string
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

    child.on('error', err => {
      stderr += err.message
      finish(1)
    })
    child.on('close', code => finish(code ?? 1))
  })
}

interface GateSessionReviewSummary {
  scannedCount: number
  highSignalCount: number
  sessionReviewContext?: string
}

function collectGateSessionReview(
  job: CronJob,
  options: {
    isManual?: boolean
    homeDir?: string
    brokerRoot?: string
    now?: Date
    adoptedProposals?: readonly HostProposal[]
    diagBuffer?: BrokerDiagRingBuffer
  },
): GateSessionReviewSummary | null {
  if (job.gate?.sessionReview !== true || options.brokerRoot === undefined) return null
  const collected = collectSessionTelemetry({
    brokerRoot: options.brokerRoot,
    ...(options.now !== undefined ? { now: options.now } : {}),
    diagBuffer: options.diagBuffer ?? brokerDiagBuffer,
    ...(options.homeDir !== undefined ? { homeDir: options.homeDir } : {}),
    ...(job.scope.kind === 'project' ? { projectPathFilter: job.scope.projectPath } : {}),
  })
  const effects = evaluateAdoptedProposalEffects(
    options.adoptedProposals ?? [],
    collected.watermark.signalHistory,
  )
  const shouldAttachContext = collected.highSignal.length > 0 || options.isManual === true
  return {
    scannedCount: collected.scannedDigests.length,
    highSignalCount: collected.highSignal.length,
    ...(shouldAttachContext
      ? { sessionReviewContext: formatSessionReviewContext(collected.highSignal, effects) }
      : {}),
  }
}

/**
 * 确定性零 Token 前置门控：
 * - 项目级校验目录存在、检查默认分支 HEAD 变化，并采集变更范围（若 lastHeadSha 失效自动回退 24h）；
 * - 支持 Git 变更与 sessionReview 混合叠加（无代码变更时自动回退/附加 sessionReviewContext）；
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
    adoptedProposals?: readonly HostProposal[]
    diagBuffer?: BrokerDiagRingBuffer
    signal?: AbortSignal
  } = {},
): Promise<GateCheckResult> {
  const gate = job.gate
  const safeEnv = buildSanitizedGateEnv()
  const { signal } = options
  const review = collectGateSessionReview(job, options)

  if (job.scope.kind === 'device') {
    if (gate?.command === undefined) {
      if (review !== null) {
        if (review.highSignalCount === 0 && options.isManual !== true) {
          return {
            pass: false,
            reason: `SessionReviewer 增量扫描 ${review.scannedCount} 个会话，未命中高信号异常，跳过（0 Token）`,
          }
        }
        return {
          pass: true,
          reason: `SessionReviewer 命中 ${review.highSignalCount}/${review.scannedCount} 个高信号会话`,
          ...(review.sessionReviewContext !== undefined
            ? { sessionReviewContext: review.sessionReviewContext }
            : {}),
        }
      }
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
    return {
      pass,
      reason: pass
        ? `设备预检通过（exitCode=${res.exitCode}${options.isManual ? ', manual' : ''}）`
        : `设备预检未命中触发条件（exitCode=${res.exitCode}），跳过（0 Token）`,
      ...(output.length > 0 ? { gateCommandOutput: output } : {}),
      ...(pass && review?.sessionReviewContext !== undefined
        ? { sessionReviewContext: review.sessionReviewContext }
        : {}),
    }
  }

  const cwd = job.scope.projectPath
  if (!existsSync(cwd)) {
    throw new Error(`项目目录不存在：${cwd}`)
  }

  const headRes = await runProcessGroupCmd('git', ['rev-parse', 'HEAD'], cwd, 10_000, safeEnv, signal)
  if (headRes.aborted) return { pass: false, reason: '前置门控已中止' }
  let headSha = headRes.exitCode === 0 ? headRes.stdout.trim() : undefined

  // Phase 2：非 Git 目录支持目录文件指纹变更门禁（复用 lastHeadSha 存储 dir:<sha>）
  if (headSha === undefined && gate?.requireDirChangesSinceLastRun === true) {
    const fp = await computeDirFingerprint(cwd).catch(() => null)
    if (fp !== null) {
      headSha = `dir:${fp}`
      if (!options.isManual && job.lastHeadSha !== undefined && headSha === job.lastHeadSha) {
        if (review === null || review.highSignalCount === 0) {
          return {
            pass: false,
            reason:
              review !== null
                ? `自上次成功运行以来目录文件无变化（${fp.slice(0, 8)}）且 SessionReviewer 增量扫描 ${review.scannedCount} 个会话未命中高信号异常，跳过（0 Token）`
                : `自上次成功运行以来目录文件无变化（${fp.slice(0, 8)}），跳过（0 Token）`,
            headSha,
          }
        }
      }
    }
  }

  const hasGitHead = headSha !== undefined && !headSha.startsWith('dir:')
  const hasCodeChanged =
    headSha !== undefined && (job.lastHeadSha === undefined || headSha !== job.lastHeadSha)
  const requireGitChanges = gate?.requireGitChangesSinceLastRun ?? true
  if (
    !options.isManual &&
    requireGitChanges &&
    headSha !== undefined &&
    hasGitHead &&
    !hasCodeChanged &&
    (review === null || review.highSignalCount === 0)
  ) {
    return {
      pass: false,
      reason:
        review !== null
          ? `仓库无新提交（HEAD=${headSha.slice(0, 8)}）且 SessionReviewer 增量扫描 ${review.scannedCount} 个会话未命中高信号异常，跳过（0 Token）`
          : `自上次成功运行以来仓库无新提交（HEAD=${headSha.slice(0, 8)}），跳过（0 Token）`,
      headSha,
    }
  }

  let recentChanges: string | undefined
  if (hasGitHead) {
    let logRes =
      job.lastHeadSha !== undefined && job.lastHeadSha !== headSha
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
    // 若 lastHeadSha 因 rebase/gc 失效，自动回退最近 24h 提交日志
    if (logRes.exitCode !== 0) {
      logRes = await runProcessGroupCmd(
        'git',
        ['log', '--stat', '-n', '10', '--since=24 hours ago'],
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
      ...(review?.sessionReviewContext !== undefined
        ? { sessionReviewContext: review.sessionReviewContext }
        : {}),
    }
  }

  let reason: string
  if (headSha === undefined) {
    reason =
      review !== null && review.highSignalCount > 0
        ? `SessionReviewer 命中 ${review.highSignalCount}/${review.scannedCount} 个高信号会话`
        : '前置门控通过'
  } else if (!requireGitChanges) {
    reason =
      review !== null && review.highSignalCount > 0
        ? `前置门控通过（未启用代码变更门禁，HEAD=${headSha.slice(0, 8)}），附加 SessionReviewer ${review.highSignalCount}/${review.scannedCount} 个高信号会话`
        : `前置门控通过（未启用代码变更门禁，HEAD=${headSha.slice(0, 8)}）`
  } else if (hasCodeChanged) {
    reason =
      review !== null && review.highSignalCount > 0
        ? `检测到代码变更（HEAD=${headSha.slice(0, 8)}），并附加 SessionReviewer ${review.highSignalCount}/${review.scannedCount} 个高信号会话`
        : `检测到代码变更（HEAD=${headSha.slice(0, 8)}）`
  } else if (review !== null && review.highSignalCount > 0) {
    reason = options.isManual
      ? `手动触发放行（HEAD=${headSha.slice(0, 8)}），附加 SessionReviewer ${review.highSignalCount}/${review.scannedCount} 个高信号会话`
      : `仓库无新提交（HEAD=${headSha.slice(0, 8)}），回退 SessionReviewer 命中 ${review.highSignalCount}/${review.scannedCount} 个高信号会话`
  } else {
    reason = `手动触发放行（HEAD=${headSha.slice(0, 8)}）`
  }

  return {
    pass: true,
    reason,
    ...(headSha !== undefined ? { headSha } : {}),
    ...(recentChanges !== undefined ? { recentChanges } : {}),
    ...(review?.sessionReviewContext !== undefined
      ? { sessionReviewContext: review.sessionReviewContext }
      : {}),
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
}): Promise<{ exitCode: number; stdout: string; stderr: string; durationMs: number }> {
  const started = Date.now()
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
