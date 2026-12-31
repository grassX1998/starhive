import { silentLogger, type Logger } from '../log.js'
import {
  repairStarhiveWindowsScheduledTasks,
  runWindowsPowerShell,
  taskBelongsToRoot,
  WINDOWS_PTY_HOST_TASK_NAME,
  type RepairWindowsScheduledTasksResult,
  type RunPowerShellImpl,
} from './scheduledTaskFix.js'

export const DEFAULT_PTY_HOST_RECOVERY_COOLDOWN_MS = 30_000

export type PtyHostRecoveryStatus =
  | 'triggered'
  | 'cooldown'
  | 'task_missing'
  | 'failed'
  | 'unsupported'

export interface PtyHostRecoveryAttempt {
  readonly status: PtyHostRecoveryStatus
  /** 本次（或合流中的）调用是否已成功触发 `StarhivePtyHost` 启动（或任务已处于 Running 态）。 */
  readonly triggered: boolean
  readonly attemptedAt: number
  readonly cooldownRemainingMs?: number
  /** 当 `status === 'cooldown'` 时，记录冷却窗口内上一次真实尝试的状态。 */
  readonly previousStatus?: Exclude<PtyHostRecoveryStatus, 'cooldown' | 'unsupported'>
  readonly detail?: string
}

export interface WindowsPtyHostRecoveryController {
  recover(reason?: string): Promise<PtyHostRecoveryAttempt>
  lastAttempt(): PtyHostRecoveryAttempt | null
}

export interface WindowsPtyHostRecoveryOptions {
  root: string
  taskName?: string
  platform?: NodeJS.Platform
  cooldownMs?: number
  now?: () => number
  env?: NodeJS.ProcessEnv
  runPowerShell?: RunPowerShellImpl
  logger?: Logger
}

interface StartTaskScriptResult {
  status?: string
  state?: string
  workingDirectory?: string
  arguments?: string
  detail?: string
}

function buildInspectAndStartScript(taskName: string): string {
  const escapedName = taskName.replace(/'/g, "''")
  return [
    "$ErrorActionPreference = 'Stop'",
    `$task = Get-ScheduledTask -TaskName '${escapedName}' -ErrorAction SilentlyContinue`,
    'if ($null -eq $task) {',
    '  [pscustomobject]@{ status = "task_missing"; detail = "scheduled task not found" } | ConvertTo-Json -Compress',
    '  exit 0',
    '}',
    '$act = $task.Actions | Select-Object -First 1',
    '$dir = if ($null -ne $act) { [string]$act.WorkingDirectory } else { "" }',
    '$argsText = if ($null -ne $act) { [string]$act.Arguments } else { "" }',
    '$state = [string]$task.State',
    'if ($state -eq "Disabled") {',
    '  [pscustomobject]@{ status = "failed"; state = $state; workingDirectory = $dir; arguments = $argsText; detail = "scheduled task is disabled" } | ConvertTo-Json -Compress',
    '  exit 0',
    '}',
    '[pscustomobject]@{ status = "ready"; state = $state; workingDirectory = $dir; arguments = $argsText } | ConvertTo-Json -Compress',
  ].join('\n')
}

function buildStartTaskScript(taskName: string): string {
  const escapedName = taskName.replace(/'/g, "''")
  return [
    "$ErrorActionPreference = 'Stop'",
    `Start-ScheduledTask -TaskName '${escapedName}'`,
    '[pscustomobject]@{ status = "triggered" } | ConvertTo-Json -Compress',
  ].join('\n')
}

function parseScriptJson(raw: string): StartTaskScriptResult {
  const trimmed = raw.trim()
  if (trimmed === '') return {}
  const parsed: unknown = JSON.parse(trimmed)
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return {}
  return parsed as StartTaskScriptResult
}

/**
 * 根据恢复尝试结果生成面向用户的精准中文提示，避免在恢复失败或任务缺失时永久误报“正在恢复”。
 */
export function formatWindowsPtyHostUnavailableMessage(
  attempt: PtyHostRecoveryAttempt | null | undefined,
): string {
  if (attempt === null || attempt === undefined) {
    return '终端服务未运行，正在恢复'
  }
  const effectiveStatus =
    attempt.status === 'cooldown' && attempt.previousStatus !== undefined
      ? attempt.previousStatus
      : attempt.status

  if (effectiveStatus === 'triggered') {
    return 'Windows 终端服务（StarhivePtyHost）未运行，正在自动恢复，请稍后重试'
  }
  if (effectiveStatus === 'task_missing') {
    return 'Windows 终端服务未运行，自动拉起 StarhivePtyHost 失败（未找到归属当前节点的计划任务），请检查计划任务或 pty-host.log'
  }
  if (effectiveStatus === 'failed') {
    return 'Windows 终端服务未运行，自动拉起 StarhivePtyHost 失败，请检查计划任务或 pty-host.log'
  }
  return '终端服务未运行，正在恢复'
}

/**
 * Windows `StarhivePtyHost` 单一真相源受控恢复器：
 * - 支持 single-flight 并发合并，避免高频 RPC 同时拉起多个 PowerShell 进程；
 * - 支持冷却节流（默认 30s），同时在冷却期内保留上次失败原因，防止对外误报“正在恢复”；
 * - 校验计划任务归属当前 root，严禁静默吞错。
 */
export function createWindowsPtyHostRecoveryController(
  options: WindowsPtyHostRecoveryOptions,
): WindowsPtyHostRecoveryController {
  const platform = options.platform ?? process.platform
  const taskName = options.taskName ?? WINDOWS_PTY_HOST_TASK_NAME
  const cooldownMs = Math.max(0, options.cooldownMs ?? DEFAULT_PTY_HOST_RECOVERY_COOLDOWN_MS)
  const now = options.now ?? (() => Date.now())
  const env = options.env ?? process.env
  const logger = options.logger ?? silentLogger
  const runPowerShell: RunPowerShellImpl =
    options.runPowerShell ??
    ((script, extraEnv) => runWindowsPowerShell(script, extraEnv, env))

  let inflight: Promise<PtyHostRecoveryAttempt> | null = null
  let lastRealAttempt: (PtyHostRecoveryAttempt & {
    status: Exclude<PtyHostRecoveryStatus, 'cooldown' | 'unsupported'>
  }) | null = null

  async function executeRecovery(reason: string): Promise<PtyHostRecoveryAttempt> {
    const attemptedAt = now()
    logger.warn(
      `windows pty-host unavailable (${reason}); attempting controlled recovery of scheduled task '${taskName}'`,
    )
    try {
      const inspectRaw = await runPowerShell(buildInspectAndStartScript(taskName))
      const inspected = parseScriptJson(inspectRaw)

      if (inspected.status === 'task_missing') {
        const detail = inspected.detail ?? `scheduled task '${taskName}' not found`
        logger.warn(`windows pty-host recovery skipped: ${detail}`)
        const res = {
          status: 'task_missing' as const,
          triggered: false,
          attemptedAt,
          detail,
        }
        lastRealAttempt = res
        return res
      }

      if (inspected.status === 'failed') {
        const detail = inspected.detail ?? `scheduled task '${taskName}' cannot be started`
        logger.warn(`windows pty-host recovery failed: ${detail}`)
        const res = {
          status: 'failed' as const,
          triggered: false,
          attemptedAt,
          detail,
        }
        lastRealAttempt = res
        return res
      }

      const belongs = taskBelongsToRoot(
        {
          workingDirectory: inspected.workingDirectory ?? '',
          arguments: inspected.arguments ?? '',
        },
        options.root,
      )
      if (!belongs) {
        const detail = `scheduled task '${taskName}' points to a different root`
        logger.warn(`windows pty-host recovery skipped: ${detail}`)
        const res = {
          status: 'task_missing' as const,
          triggered: false,
          attemptedAt,
          detail,
        }
        lastRealAttempt = res
        return res
      }

      const state = (inspected.state ?? '').trim()
      if (state.toLowerCase() === 'running' || state.toLowerCase() === 'queued') {
        const detail = `scheduled task '${taskName}' is already ${state}`
        logger.info(`windows pty-host recovery: ${detail}`)
        const res = {
          status: 'triggered' as const,
          triggered: true,
          attemptedAt,
          detail,
        }
        lastRealAttempt = res
        return res
      }

      await runPowerShell(buildStartTaskScript(taskName))
      const detail = `started scheduled task '${taskName}'${state !== '' ? ` from state=${state}` : ''}`
      logger.info(`windows pty-host recovery succeeded: ${detail}`)
      const res = {
        status: 'triggered' as const,
        triggered: true,
        attemptedAt,
        detail,
      }
      lastRealAttempt = res
      return res
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error)
      logger.warn(`windows pty-host recovery failed for '${taskName}': ${detail}`)
      const res = {
        status: 'failed' as const,
        triggered: false,
        attemptedAt,
        detail,
      }
      lastRealAttempt = res
      return res
    }
  }

  return {
    recover(reason = 'on_demand'): Promise<PtyHostRecoveryAttempt> {
      if (platform !== 'win32') {
        return Promise.resolve({
          status: 'unsupported',
          triggered: false,
          attemptedAt: now(),
        })
      }
      if (inflight !== null) return inflight

      const nowMs = now()
      if (lastRealAttempt !== null && cooldownMs > 0) {
        const elapsed = nowMs - lastRealAttempt.attemptedAt
        if (elapsed >= 0 && elapsed < cooldownMs) {
          const remaining = cooldownMs - elapsed
          logger.debug(
            `windows pty-host recovery throttled (${reason}): previous=${lastRealAttempt.status}, cooldownRemainingMs=${remaining}`,
          )
          return Promise.resolve({
            status: 'cooldown',
            triggered: false,
            attemptedAt: nowMs,
            cooldownRemainingMs: remaining,
            previousStatus: lastRealAttempt.status,
            ...(lastRealAttempt.detail !== undefined ? { detail: lastRealAttempt.detail } : {}),
          })
        }
      }

      const task = executeRecovery(reason).finally(() => {
        if (inflight === task) inflight = null
      })
      inflight = task
      return task
    },

    lastAttempt(): PtyHostRecoveryAttempt | null {
      return lastRealAttempt
    },
  }
}

export interface WindowsPtyHostStartupBootstrapOptions {
  root: string
  platform?: NodeJS.Platform
  logger?: Logger
  recovery?: WindowsPtyHostRecoveryController
  repairTasks?: () => Promise<RepairWindowsScheduledTasksResult>
  checkPtyHostReady: () => Promise<boolean>
}

export interface WindowsPtyHostStartupBootstrapResult {
  repaired: RepairWindowsScheduledTasksResult
  alreadyReady: boolean
  recoveryAttempt: PtyHostRecoveryAttempt | null
}

/**
 * Windows Broker 启动自愈编排：
 * 1. 先执行 `repairStarhiveWindowsScheduledTasks` 幂等修复任务定义与 VBS 包装；
 * 2. 再探测 `starhive-pty-host` 是否可达；
 * 3. 若不可达，经共享受控恢复器主动触发一次 `StarhivePtyHost` 拉起（覆盖重启与 OTA 热更新后离线场景）。
 */
export async function ensureWindowsPtyHostOnStartup(
  options: WindowsPtyHostStartupBootstrapOptions,
): Promise<WindowsPtyHostStartupBootstrapResult> {
  const platform = options.platform ?? process.platform
  if (platform !== 'win32') {
    return {
      repaired: { migrated: [], vbsUpdated: [], skipped: [] },
      alreadyReady: true,
      recoveryAttempt: null,
    }
  }
  const logger = options.logger ?? silentLogger
  const repaired = await (options.repairTasks !== undefined
    ? options.repairTasks()
    : repairStarhiveWindowsScheduledTasks({ root: options.root, platform, logger }))

  let ready = false
  try {
    ready = await options.checkPtyHostReady()
  } catch (error) {
    logger.warn(
      `windows pty-host startup readiness probe failed: ${error instanceof Error ? error.message : String(error)}`,
    )
    ready = false
  }
  if (ready) {
    return { repaired, alreadyReady: true, recoveryAttempt: null }
  }

  const recovery =
    options.recovery ?? createWindowsPtyHostRecoveryController({ root: options.root, platform, logger })
  const recoveryAttempt = await recovery.recover('broker_startup')
  return { repaired, alreadyReady: false, recoveryAttempt }
}
