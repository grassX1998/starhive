import { execFile } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'

import { silentLogger, type Logger } from '../log.js'
import { atomicWriteFileSync } from '../shared/atomicFs.js'

export const WINDOWS_BROKER_TASK_NAME = 'StarhiveBroker'
export const WINDOWS_PTY_HOST_TASK_NAME = 'StarhivePtyHost'
export const TARGET_TASK_RESTART_COUNT = 999

const POWERSHELL_TIMEOUT_MS = 10_000

export interface ScheduledTaskSettingsSnapshot {
  executionTimeLimit: string
  restartCount: number
  restartInterval: string
  allowStartIfOnBatteries: boolean
  dontStopIfGoingOnBatteries: boolean
  startWhenAvailable: boolean
  multipleInstances: string
}

export interface ScheduledTaskActionSnapshot {
  name: string
  exists: boolean
  execute: string
  arguments: string
  workingDirectory: string
  hasEnabledLogonTrigger?: boolean
  settings?: ScheduledTaskSettingsSnapshot
}

export interface ScheduledTaskUpdateSpec {
  name: string
  execute: string
  arguments: string
  workingDirectory: string
  ensureLogonTrigger: boolean
  ensureKeepAliveSettings: boolean
}

export type RunPowerShellImpl = (
  script: string,
  extraEnv?: Record<string, string>,
) => Promise<string>

export interface RepairWindowsScheduledTasksOptions {
  root: string
  platform?: NodeJS.Platform
  env?: NodeJS.ProcessEnv
  execPath?: string
  existsImpl?: (filePath: string) => boolean
  runPowerShell?: RunPowerShellImpl
  logger?: Logger
}

export interface RepairWindowsScheduledTasksResult {
  migrated: string[]
  vbsUpdated: string[]
  skipped: string[]
}

const QUERY_TASKS_SCRIPT = [
  `$names = @('${WINDOWS_BROKER_TASK_NAME}', '${WINDOWS_PTY_HOST_TASK_NAME}')`,
  '$result = foreach ($name in $names) {',
  '  $task = Get-ScheduledTask -TaskName $name -ErrorAction SilentlyContinue',
  '  if ($null -eq $task) {',
  '    [pscustomobject]@{ name = $name; exists = $false; execute = ""; arguments = ""; workingDirectory = ""; hasEnabledLogonTrigger = $false; settings = $null }',
  '  } else {',
  '    $act = $task.Actions | Select-Object -First 1',
  '    $hasTrigger = [bool](@($task.Triggers) | Where-Object {',
  '      $_.Enabled -and ($_.CimClass.CimClassName -eq "MSFT_TaskLogonTrigger" -or $_.CimClass.CimClassName -eq "MSFT_TaskBootTrigger")',
  '    } | Select-Object -First 1)',
  '    $st = $task.Settings',
  '    [pscustomobject]@{',
  '      name = $name',
  '      exists = $true',
  '      execute = [string]$act.Execute',
  '      arguments = [string]$act.Arguments',
  '      workingDirectory = [string]$act.WorkingDirectory',
  '      hasEnabledLogonTrigger = $hasTrigger',
  '      settings = [pscustomobject]@{',
  '        executionTimeLimit = [string]$st.ExecutionTimeLimit',
  '        restartCount = [int]$st.RestartCount',
  '        restartInterval = [string]$st.RestartInterval',
  '        allowStartIfOnBatteries = [bool]$st.AllowStartIfOnBatteries',
  '        dontStopIfGoingOnBatteries = [bool]$st.DontStopIfGoingOnBatteries',
  '        startWhenAvailable = [bool]$st.StartWhenAvailable',
  '        multipleInstances = [string]$st.MultipleInstances',
  '      }',
  '    }',
  '  }',
  '}',
  '$result | ConvertTo-Json -Depth 4 -Compress',
].join('\n')

const UPDATE_TASKS_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  '$items = $env:STARHIVE_TASK_UPDATES_JSON | ConvertFrom-Json',
  '$userId = [System.Security.Principal.WindowsIdentity]::GetCurrent().Name',
  'if ([string]::IsNullOrWhiteSpace($userId)) {',
  '  $userId = if ($env:USERDOMAIN) { "$($env:USERDOMAIN)\\$($env:USERNAME)" } else { $env:USERNAME }',
  '}',
  'foreach ($item in @($items)) {',
  '  $action = New-ScheduledTaskAction -Execute $item.execute -Argument $item.arguments -WorkingDirectory $item.workingDirectory',
  '  $params = @{ TaskName = $item.name; Action = $action }',
  '  if ($item.ensureKeepAliveSettings) {',
  `    $params["Settings"] = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable -MultipleInstances IgnoreNew -RestartCount ${TARGET_TASK_RESTART_COUNT} -RestartInterval (New-TimeSpan -Minutes 1) -ExecutionTimeLimit ([TimeSpan]::Zero)`,
  '  }',
  '  if ($item.ensureLogonTrigger) {',
  '    $params["Trigger"] = New-ScheduledTaskTrigger -AtLogOn -User $userId',
  '  }',
  '  Set-ScheduledTask @params | Out-Null',
  '}',
].join('\n')

function isWindowsStylePath(value: string): boolean {
  return /^[a-zA-Z]:[\\/]|^\\\\/.test(value) || value.includes('\\')
}

function joinRootPath(root: string, ...segments: string[]): string {
  return isWindowsStylePath(root)
    ? path.win32.join(root, ...segments)
    : path.join(root, ...segments)
}

function normalizePathForCompare(value: string): string {
  const trimmed = value.trim().replace(/^"(.*)"$/, '$1').replace(/\//g, '\\').toLowerCase()
  if (/^[a-z]:\\$/.test(trimmed)) return trimmed
  return trimmed.replace(/\\+$/, '')
}

function normalizeRoot(root: string): string {
  const resolved = isWindowsStylePath(root) ? path.win32.resolve(root) : path.resolve(root)
  if (/^[a-zA-Z]:\\$/.test(resolved)) return resolved
  return resolved.replace(/[\\/]+$/, '')
}

/** 转义 VBScript 字符串字面量，禁止包含换行或 NUL 控制字符。 */
export function escapeVbsString(value: string): string {
  if (/[\r\n\0]/.test(value)) {
    throw new Error('VBScript string literal must not contain CR/LF/NUL characters')
  }
  return value.replace(/"/g, '""')
}

/**
 * 构造与 `scripts/install-win.ps1` 一致的无窗口 VBScript 启动包装器（SW_HIDE=0，bWaitOnReturn=True）。
 * 当提供 `logPath` 时通过 `%ComSpec% /d /s /c "... >> \"<logPath>\" 2>&1"` 在隐藏窗口下将 stdout/stderr
 * 重定向到日志文件，既避免存量旧版 `launcher.mjs` 或 `pty-host` 因无有效控制台句柄退出，又完整落盘错误日志。
 */
export function buildHiddenLaunchVbs(input: {
  exe: string
  args: string
  workingDirectory: string
  logPath?: string
}): string {
  const escapedDir = escapeVbsString(input.workingDirectory)
  const logPath = input.logPath?.trim() ?? ''
  if (logPath !== '') {
    const innerCmd = `"${input.exe}" ${input.args} >> "${logPath}" 2>&1`
    const escapedSuffix = escapeVbsString(` /d /s /c "${innerCmd}"`)
    return [
      'Option Explicit',
      'Dim shell, comSpec, exitCode',
      'Set shell = CreateObject("WScript.Shell")',
      `shell.CurrentDirectory = "${escapedDir}"`,
      'comSpec = shell.ExpandEnvironmentStrings("%ComSpec%")',
      'If comSpec = "" Or comSpec = "%ComSpec%" Then comSpec = "cmd.exe"',
      `exitCode = shell.Run("""" & comSpec & """${escapedSuffix}", 0, True)`,
      'WScript.Quit exitCode',
      '',
    ].join('\r\n')
  }
  const escapedCmd = escapeVbsString(`"${input.exe}" ${input.args}`)
  return [
    'Option Explicit',
    'Dim shell, exitCode',
    'Set shell = CreateObject("WScript.Shell")',
    `shell.CurrentDirectory = "${escapedDir}"`,
    `exitCode = shell.Run("${escapedCmd}", 0, True)`,
    'WScript.Quit exitCode',
    '',
  ].join('\r\n')
}

/** 编码为 UTF-16 LE with BOM，确保 Windows `wscript.exe` 正确解析任意 Unicode 路径。 */
export function encodeUtf16LeWithBom(content: string): Buffer {
  return Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(content, 'utf16le')])
}

export function brokerTaskVbsPath(root: string): string {
  return joinRootPath(normalizeRoot(root), 'state', 'starhive-broker.vbs')
}

export function ptyHostTaskVbsPath(root: string): string {
  return joinRootPath(normalizeRoot(root), 'state', 'starhive-pty-host.vbs')
}

export function brokerTaskLogPath(root: string): string {
  return joinRootPath(normalizeRoot(root), 'state', 'broker-task.log')
}

export function ptyHostTaskLogPath(root: string): string {
  return joinRootPath(normalizeRoot(root), 'state', 'pty-host.log')
}

export function buildHiddenTaskArgument(vbsPath: string): string {
  return `//B //Nologo "${vbsPath}"`
}

export function resolveWscriptExe(
  env: NodeJS.ProcessEnv = process.env,
  existsImpl: (filePath: string) => boolean = existsSync,
): string {
  const systemRoot = (env.SystemRoot ?? env.SYSTEMROOT ?? '').trim()
  if (systemRoot !== '') {
    const candidate = path.win32.join(systemRoot, 'System32', 'wscript.exe')
    if (existsImpl(candidate)) return candidate
  }
  return 'wscript.exe'
}

export function resolveTargetNodeExe(
  root: string,
  execPath: string = process.execPath,
  existsImpl: (filePath: string) => boolean = existsSync,
): string {
  const bundled = joinRootPath(normalizeRoot(root), 'runtime', 'node.exe')
  return existsImpl(bundled) ? bundled : execPath
}

/** 校验计划任务现有 Action 是否已经指向无窗口 `wscript.exe //B //Nologo "<vbsPath>"`。 */
export function isAlreadyHiddenTaskAction(
  action: Pick<ScheduledTaskActionSnapshot, 'execute' | 'arguments' | 'workingDirectory'>,
  expectedVbsPath: string,
  expectedRoot: string,
): boolean {
  const execNorm = normalizePathForCompare(action.execute)
  const execBase = execNorm.split('\\').pop() ?? ''
  if (execBase !== 'wscript.exe') return false

  const actualArgs = action.arguments.trim().replace(/\s+/g, ' ').replace(/\//g, '\\').toLowerCase()
  const expectedArgs = buildHiddenTaskArgument(expectedVbsPath)
    .trim()
    .replace(/\s+/g, ' ')
    .replace(/\//g, '\\')
    .toLowerCase()
  if (actualArgs !== expectedArgs) return false

  const actualDir = normalizePathForCompare(action.workingDirectory)
  const targetDir = normalizePathForCompare(expectedRoot)
  return actualDir === targetDir
}

/** 校验计划任务保活设置（不限运行时长、失败自动重启、电池供电与错过补跑、防多实例冲突）。 */
export function hasReliableKeepAliveSettings(
  settings: ScheduledTaskSettingsSnapshot | undefined,
): boolean {
  if (settings === undefined) return false
  const limit = settings.executionTimeLimit.trim().toUpperCase()
  const interval = settings.restartInterval.trim().toUpperCase()
  const multi = settings.multipleInstances.trim().toLowerCase()
  return (
    limit === 'PT0S' &&
    settings.restartCount >= TARGET_TASK_RESTART_COUNT &&
    interval === 'PT1M' &&
    settings.allowStartIfOnBatteries &&
    settings.dontStopIfGoingOnBatteries &&
    settings.startWhenAvailable &&
    (multi === 'ignorenew' || multi === '2')
  )
}

/** 判断现有计划任务是否归属于当前 root（防止多实例环境下误改其他 root 的任务）。 */
export function taskBelongsToRoot(
  action: Pick<ScheduledTaskActionSnapshot, 'arguments' | 'workingDirectory'>,
  root: string,
): boolean {
  const targetRoot = normalizePathForCompare(root)
  const actualDir = normalizePathForCompare(action.workingDirectory)
  if (actualDir !== '') {
    return actualDir === targetRoot
  }
  const actualArgs = action.arguments.replace(/\//g, '\\').toLowerCase()
  return actualArgs.includes(targetRoot)
}

export function runWindowsPowerShell(
  script: string,
  extraEnv?: Record<string, string>,
  baseEnv: NodeJS.ProcessEnv = process.env,
): Promise<string> {
  return new Promise((resolvePromise, rejectPromise) => {
    execFile(
      'powershell.exe',
      ['-NoLogo', '-NonInteractive', '-NoProfile', '-Command', script],
      {
        env: extraEnv !== undefined ? { ...baseEnv, ...extraEnv } : baseEnv,
        encoding: 'utf8',
        timeout: POWERSHELL_TIMEOUT_MS,
        windowsHide: true,
        maxBuffer: 1024 * 1024,
      },
      (error, stdout, stderr) => {
        if (error !== null) {
          const detail = (stderr || stdout || error.message).trim()
          rejectPromise(new Error(detail || error.message))
          return
        }
        resolvePromise(stdout)
      },
    )
  })
}

function parseSettingsSnapshot(raw: unknown): ScheduledTaskSettingsSnapshot | undefined {
  if (typeof raw !== 'object' || raw === null) return undefined
  const rec = raw as Record<string, unknown>
  return {
    executionTimeLimit: typeof rec.executionTimeLimit === 'string' ? rec.executionTimeLimit : '',
    restartCount: typeof rec.restartCount === 'number' ? rec.restartCount : 0,
    restartInterval: typeof rec.restartInterval === 'string' ? rec.restartInterval : '',
    allowStartIfOnBatteries: rec.allowStartIfOnBatteries === true,
    dontStopIfGoingOnBatteries: rec.dontStopIfGoingOnBatteries === true,
    startWhenAvailable: rec.startWhenAvailable === true,
    multipleInstances: typeof rec.multipleInstances === 'string' ? rec.multipleInstances : '',
  }
}

function parseTaskSnapshots(raw: string): ScheduledTaskActionSnapshot[] {
  const trimmed = raw.trim()
  if (trimmed === '') return []
  const parsed: unknown = JSON.parse(trimmed)
  const list = Array.isArray(parsed) ? parsed : [parsed]
  const out: ScheduledTaskActionSnapshot[] = []
  for (const item of list) {
    if (typeof item !== 'object' || item === null) continue
    const rec = item as Record<string, unknown>
    if (typeof rec.name !== 'string') continue
    const settings = parseSettingsSnapshot(rec.settings)
    out.push({
      name: rec.name,
      exists: rec.exists === true,
      execute: typeof rec.execute === 'string' ? rec.execute : '',
      arguments: typeof rec.arguments === 'string' ? rec.arguments : '',
      workingDirectory: typeof rec.workingDirectory === 'string' ? rec.workingDirectory : '',
      ...(typeof rec.hasEnabledLogonTrigger === 'boolean'
        ? { hasEnabledLogonTrigger: rec.hasEnabledLogonTrigger }
        : {}),
      ...(settings !== undefined ? { settings } : {}),
    })
  }
  return out
}

function ensureVbsFile(filePath: string, expectedContent: string): boolean {
  const expectedBytes = encodeUtf16LeWithBom(expectedContent)
  try {
    const existing = readFileSync(filePath)
    if (existing.equals(expectedBytes)) return false
  } catch {
    // 文件不存在或不可读时重写
  }
  atomicWriteFileSync(filePath, expectedBytes, 0o600)
  return true
}

/**
 * 存量 Windows 节点启动自愈：
 * 将旧的直接运行 `node.exe` / `cmd.exe` 的 `StarhiveBroker`、`StarhivePtyHost` 计划任务
 * 幂等迁移为 `wscript.exe //B //Nologo "<root>\state\starhive-*.vbs"` 无窗口后台启动，
 * 并同步补齐登录自启触发器与可靠后台保活设置（不限时长、失败自动重启、防多实例冲突）。
 * 仅更新已存在且归属于当前 root 的计划任务定义，绝不停止或重启运行中的任务（保护 ConPTY 会话与自身）。
 */
export async function repairStarhiveWindowsScheduledTasks(
  options: RepairWindowsScheduledTasksOptions,
): Promise<RepairWindowsScheduledTasksResult> {
  const platform = options.platform ?? process.platform
  if (platform !== 'win32') {
    return { migrated: [], vbsUpdated: [], skipped: [] }
  }

  const logger = options.logger ?? silentLogger
  const env = options.env ?? process.env
  const existsImpl = options.existsImpl ?? existsSync
  const runPowerShell: RunPowerShellImpl =
    options.runPowerShell ??
    ((script, extraEnv) => runWindowsPowerShell(script, extraEnv, env))

  const root = normalizeRoot(options.root)
  const nodeExe = resolveTargetNodeExe(root, options.execPath ?? process.execPath, existsImpl)
  const wscriptExe = resolveWscriptExe(env, existsImpl)

  let snapshots: ScheduledTaskActionSnapshot[]
  try {
    const raw = await runPowerShell(QUERY_TASKS_SCRIPT)
    snapshots = parseTaskSnapshots(raw)
  } catch (error) {
    logger.warn(
      `failed to inspect Windows scheduled tasks for hidden-launch migration: ${(error as Error).message}`,
    )
    return { migrated: [], vbsUpdated: [], skipped: [] }
  }

  const specs: Record<
    string,
    { entryPath: string; args: string; vbsPath: string; logPath: string }
  > = {
    [WINDOWS_BROKER_TASK_NAME]: {
      entryPath: joinRootPath(root, 'launcher', 'launcher.mjs'),
      args: `"${joinRootPath(root, 'launcher', 'launcher.mjs')}" --root "${root}" -- run --zero-hub`,
      vbsPath: brokerTaskVbsPath(root),
      logPath: brokerTaskLogPath(root),
    },
    [WINDOWS_PTY_HOST_TASK_NAME]: {
      entryPath: joinRootPath(root, 'current', 'main.mjs'),
      args: `"${joinRootPath(root, 'current', 'main.mjs')}" pty-host --root "${root}"`,
      vbsPath: ptyHostTaskVbsPath(root),
      logPath: ptyHostTaskLogPath(root),
    },
  }

  const vbsUpdated: string[] = []
  const skipped: string[] = []
  const toUpdate: ScheduledTaskUpdateSpec[] = []

  for (const snap of snapshots) {
    const spec = specs[snap.name]
    if (spec === undefined || !snap.exists) {
      skipped.push(snap.name)
      continue
    }
    if (!taskBelongsToRoot(snap, root)) {
      logger.info(`skipping scheduled task '${snap.name}' migration: points to a different root`)
      skipped.push(snap.name)
      continue
    }
    if (!existsImpl(spec.entryPath)) {
      logger.warn(
        `skipping scheduled task '${snap.name}' migration: entry not found at ${spec.entryPath}`,
      )
      skipped.push(snap.name)
      continue
    }

    try {
      const vbsContent = buildHiddenLaunchVbs({
        exe: nodeExe,
        args: spec.args,
        workingDirectory: root,
        logPath: spec.logPath,
      })
      if (ensureVbsFile(spec.vbsPath, vbsContent)) {
        vbsUpdated.push(snap.name)
      }
    } catch (error) {
      logger.warn(
        `failed to write hidden launcher VBS for '${snap.name}': ${(error as Error).message}`,
      )
      skipped.push(snap.name)
      continue
    }

    const actionOk = isAlreadyHiddenTaskAction(snap, spec.vbsPath, root)
    const triggerOk = snap.hasEnabledLogonTrigger === true
    const settingsOk = hasReliableKeepAliveSettings(snap.settings)
    if (actionOk && triggerOk && settingsOk) {
      skipped.push(snap.name)
      continue
    }

    toUpdate.push({
      name: snap.name,
      execute: wscriptExe,
      arguments: buildHiddenTaskArgument(spec.vbsPath),
      workingDirectory: root,
      ensureLogonTrigger: !triggerOk,
      ensureKeepAliveSettings: !settingsOk,
    })
  }

  if (toUpdate.length === 0) {
    if (vbsUpdated.length > 0) {
      logger.info(
        `updated Windows hidden launcher VBS wrapper(s) with log redirection: ${vbsUpdated.join(', ')}`,
      )
    }
    return { migrated: [], vbsUpdated, skipped }
  }

  try {
    await runPowerShell(UPDATE_TASKS_SCRIPT, {
      STARHIVE_TASK_UPDATES_JSON: JSON.stringify(toUpdate),
    })
    const migrated = toUpdate.map(item => item.name)
    logger.info(
      `migrated Windows scheduled task(s) to hidden wscript launcher with keep-alive settings: ${migrated.join(', ')}`,
    )
    return { migrated, vbsUpdated, skipped }
  } catch (error) {
    logger.warn(
      `failed to update Windows scheduled tasks (${toUpdate.map(item => item.name).join(', ')}): ${(error as Error).message}`,
    )
    return { migrated: [], vbsUpdated, skipped }
  }
}
