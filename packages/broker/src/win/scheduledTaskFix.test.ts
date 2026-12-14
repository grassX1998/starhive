import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  brokerTaskLogPath,
  brokerTaskVbsPath,
  buildHiddenLaunchVbs,
  buildHiddenTaskArgument,
  encodeUtf16LeWithBom,
  escapeVbsString,
  hasReliableKeepAliveSettings,
  isAlreadyHiddenTaskAction,
  ptyHostTaskLogPath,
  ptyHostTaskVbsPath,
  repairStarhiveWindowsScheduledTasks,
  TARGET_TASK_RESTART_COUNT,
  taskBelongsToRoot,
  WINDOWS_BROKER_TASK_NAME,
  WINDOWS_PTY_HOST_TASK_NAME,
  type ScheduledTaskSettingsSnapshot,
  type ScheduledTaskUpdateSpec,
} from './scheduledTaskFix.js'

const tempDirs: string[] = []

const RELIABLE_SETTINGS: ScheduledTaskSettingsSnapshot = {
  executionTimeLimit: 'PT0S',
  restartCount: TARGET_TASK_RESTART_COUNT,
  restartInterval: 'PT1M',
  allowStartIfOnBatteries: true,
  dontStopIfGoingOnBatteries: true,
  startWhenAvailable: true,
  multipleInstances: 'IgnoreNew',
}

function makeTempRoot(): string {
  const dir = mkdtempSync(join(tmpdir(), 'starhive-win-task-fix-'))
  tempDirs.push(dir)
  mkdirSync(join(dir, 'launcher'), { recursive: true })
  mkdirSync(join(dir, 'current'), { recursive: true })
  mkdirSync(join(dir, 'runtime'), { recursive: true })
  writeFileSync(join(dir, 'launcher', 'launcher.mjs'), '// launcher\n')
  writeFileSync(join(dir, 'current', 'main.mjs'), '// broker\n')
  writeFileSync(join(dir, 'runtime', 'node.exe'), '')
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('scheduledTaskFix', () => {
  it('escapes VBScript strings, rejects control newlines, and encodes UTF-16 LE with BOM', () => {
    expect(escapeVbsString('C:\\Users\\张三\\AppData\\"starhive"')).toBe(
      'C:\\Users\\张三\\AppData\\""starhive""',
    )
    expect(() => escapeVbsString('a\nb')).toThrow(/CR\/LF\/NUL/)
    expect(() => escapeVbsString('a\rb')).toThrow(/CR\/LF\/NUL/)
    expect(() => escapeVbsString('a\0b')).toThrow(/CR\/LF\/NUL/)

    const script = buildHiddenLaunchVbs({
      exe: 'C:\\Users\\张三\\AppData\\Local\\starhive-broker2\\runtime\\node.exe',
      args: '"C:\\Users\\张三\\AppData\\Local\\starhive-broker2\\launcher\\launcher.mjs" --root "C:\\Users\\张三\\AppData\\Local\\starhive-broker2" -- run --zero-hub',
      workingDirectory: 'C:\\Users\\张三\\AppData\\Local\\starhive-broker2',
      logPath: 'C:\\Users\\张三\\AppData\\Local\\starhive-broker2\\state\\broker-task.log',
    })
    expect(script).toContain('ExpandEnvironmentStrings("%ComSpec%")')
    expect(script).toContain('/d /s /c')
    expect(script).toContain('>> ""C:\\Users\\张三\\AppData\\Local\\starhive-broker2\\state\\broker-task.log"" 2>&1')
    expect(script).toContain('shell.Run(')
    expect(script).toContain(', 0, True)')
    expect(script).toContain('WScript.Quit exitCode')

    const bytes = encodeUtf16LeWithBom(script)
    expect(bytes[0]).toBe(0xff)
    expect(bytes[1]).toBe(0xfe)
    expect(bytes.subarray(2).toString('utf16le')).toBe(script)
  })

  it.each([
    {
      name: 'exact wscript full path',
      execute: 'C:\\Windows\\System32\\wscript.exe',
      arguments: '//B //Nologo "C:\\starhive\\state\\starhive-broker.vbs"',
      workingDirectory: 'C:\\starhive',
      expected: true,
    },
    {
      name: 'bare wscript.exe with case/slash differences',
      execute: 'WSCRIPT.EXE',
      arguments: '//b  //nologo "c:/starhive/state/starhive-broker.vbs"',
      workingDirectory: 'c:\\starhive\\',
      expected: true,
    },
    {
      name: 'legacy node.exe task',
      execute: 'C:\\starhive\\runtime\\node.exe',
      arguments: '"C:\\starhive\\launcher\\launcher.mjs" --root "C:\\starhive" -- run --zero-hub',
      workingDirectory: 'C:\\starhive',
      expected: false,
    },
    {
      name: 'legacy cmd.exe task',
      execute: 'C:\\Windows\\System32\\cmd.exe',
      arguments: '/c node.exe launcher.mjs',
      workingDirectory: 'C:\\starhive',
      expected: false,
    },
  ])('isAlreadyHiddenTaskAction: $name', ({ execute, arguments: args, workingDirectory, expected }) => {
    expect(
      isAlreadyHiddenTaskAction(
        { execute, arguments: args, workingDirectory },
        'C:\\starhive\\state\\starhive-broker.vbs',
        'C:\\starhive',
      ),
    ).toBe(expected)
  })

  it.each([
    { name: 'full reliable settings', settings: RELIABLE_SETTINGS, expected: true },
    { name: 'numeric IgnoreNew enum', settings: { ...RELIABLE_SETTINGS, multipleInstances: '2' }, expected: true },
    { name: 'legacy RestartCount=3', settings: { ...RELIABLE_SETTINGS, restartCount: 3 }, expected: false },
    { name: 'default 72h ExecutionTimeLimit', settings: { ...RELIABLE_SETTINGS, executionTimeLimit: 'PT72H' }, expected: false },
    { name: 'StartWhenAvailable disabled', settings: { ...RELIABLE_SETTINGS, startWhenAvailable: false }, expected: false },
    { name: 'missing settings', settings: undefined, expected: false },
  ])('hasReliableKeepAliveSettings: $name', ({ settings, expected }) => {
    expect(hasReliableKeepAliveSettings(settings)).toBe(expected)
  })

  it('taskBelongsToRoot distinguishes current root from another installation', () => {
    expect(
      taskBelongsToRoot(
        { arguments: '"C:\\starhive\\launcher\\launcher.mjs"', workingDirectory: 'C:\\starhive\\' },
        'c:\\starhive',
      ),
    ).toBe(true)
    expect(
      taskBelongsToRoot(
        { arguments: '"C:\\other\\launcher\\launcher.mjs"', workingDirectory: 'C:\\other' },
        'C:\\starhive',
      ),
    ).toBe(false)
    expect(
      taskBelongsToRoot(
        { arguments: '"C:\\starhive\\current\\main.mjs" pty-host --root "C:\\starhive"', workingDirectory: '' },
        'C:\\starhive',
      ),
    ).toBe(true)
  })

  it('no-ops on non-win32 platforms without invoking PowerShell', async () => {
    const runPowerShell = vi.fn()
    const result = await repairStarhiveWindowsScheduledTasks({
      root: makeTempRoot(),
      platform: 'linux',
      runPowerShell,
    })
    expect(result).toEqual({ migrated: [], vbsUpdated: [], skipped: [] })
    expect(runPowerShell).not.toHaveBeenCalled()
  })

  it('migrates legacy tasks to hidden wscript wrappers and upgrades keep-alive settings/triggers idempotently', async () => {
    const root = makeTempRoot()
    const updatedPayloads: ScheduledTaskUpdateSpec[][] = []

    const runPowerShell = vi.fn(async (_script: string, extraEnv?: Record<string, string>) => {
      if (extraEnv?.STARHIVE_TASK_UPDATES_JSON !== undefined) {
        updatedPayloads.push(JSON.parse(extraEnv.STARHIVE_TASK_UPDATES_JSON) as ScheduledTaskUpdateSpec[])
        return ''
      }
      return JSON.stringify([
        {
          name: WINDOWS_BROKER_TASK_NAME,
          exists: true,
          execute: join(root, 'runtime', 'node.exe'),
          arguments: `"${join(root, 'launcher', 'launcher.mjs')}" --root "${root}" -- run --zero-hub`,
          workingDirectory: root,
          hasEnabledLogonTrigger: true,
          settings: { ...RELIABLE_SETTINGS, restartCount: 3, startWhenAvailable: false },
        },
        {
          name: WINDOWS_PTY_HOST_TASK_NAME,
          exists: true,
          execute: 'cmd.exe',
          arguments: `/c "${join(root, 'runtime', 'node.exe')}" "${join(root, 'current', 'main.mjs')}" pty-host --root "${root}"`,
          workingDirectory: root,
          hasEnabledLogonTrigger: false,
          settings: { ...RELIABLE_SETTINGS, executionTimeLimit: 'PT72H' },
        },
      ])
    })

    const first = await repairStarhiveWindowsScheduledTasks({
      root,
      platform: 'win32',
      env: { SystemRoot: 'C:\\Windows' },
      runPowerShell,
    })

    expect(first.migrated).toEqual([WINDOWS_BROKER_TASK_NAME, WINDOWS_PTY_HOST_TASK_NAME])
    expect(first.vbsUpdated).toEqual([WINDOWS_BROKER_TASK_NAME, WINDOWS_PTY_HOST_TASK_NAME])
    expect(updatedPayloads).toHaveLength(1)
    expect(updatedPayloads[0]).toEqual([
      {
        name: WINDOWS_BROKER_TASK_NAME,
        execute: 'wscript.exe',
        arguments: buildHiddenTaskArgument(brokerTaskVbsPath(root)),
        workingDirectory: root,
        ensureLogonTrigger: false,
        ensureKeepAliveSettings: true,
      },
      {
        name: WINDOWS_PTY_HOST_TASK_NAME,
        execute: 'wscript.exe',
        arguments: buildHiddenTaskArgument(ptyHostTaskVbsPath(root)),
        workingDirectory: root,
        ensureLogonTrigger: true,
        ensureKeepAliveSettings: true,
      },
    ])

    // Verify UTF-16 LE BOM VBS files on disk include hidden log redirection
    const brokerVbsBytes = readFileSync(brokerTaskVbsPath(root))
    expect(brokerVbsBytes[0]).toBe(0xff)
    expect(brokerVbsBytes[1]).toBe(0xfe)
    const brokerVbsText = brokerVbsBytes.subarray(2).toString('utf16le')
    expect(brokerVbsText).toContain('launcher.mjs')
    expect(brokerVbsText).toContain(brokerTaskLogPath(root))
    expect(brokerVbsText).toContain('/d /s /c')
    expect(brokerVbsText).toContain(', 0, True)')

    const ptyVbsText = readFileSync(ptyHostTaskVbsPath(root)).subarray(2).toString('utf16le')
    expect(ptyVbsText).toContain('pty-host')
    expect(ptyVbsText).toContain(ptyHostTaskLogPath(root))
    expect(ptyVbsText).toContain(', 0, True)')

    // Second run with already-migrated tasks and reliable settings should be completely idempotent
    const runPowerShellSecond = vi.fn(async () =>
      JSON.stringify([
        {
          name: WINDOWS_BROKER_TASK_NAME,
          exists: true,
          execute: 'wscript.exe',
          arguments: buildHiddenTaskArgument(brokerTaskVbsPath(root)),
          workingDirectory: root,
          hasEnabledLogonTrigger: true,
          settings: RELIABLE_SETTINGS,
        },
        {
          name: WINDOWS_PTY_HOST_TASK_NAME,
          exists: true,
          execute: 'wscript.exe',
          arguments: buildHiddenTaskArgument(ptyHostTaskVbsPath(root)),
          workingDirectory: root,
          hasEnabledLogonTrigger: true,
          settings: RELIABLE_SETTINGS,
        },
      ]),
    )
    const second = await repairStarhiveWindowsScheduledTasks({
      root,
      platform: 'win32',
      runPowerShell: runPowerShellSecond,
    })
    expect(second.migrated).toEqual([])
    expect(second.vbsUpdated).toEqual([])
    expect(runPowerShellSecond).toHaveBeenCalledTimes(1)
  })

  it('skips missing tasks, tasks belonging to another root, and tolerates PowerShell errors', async () => {
    const root = makeTempRoot()
    const runPowerShell = vi.fn(async () =>
      JSON.stringify([
        {
          name: WINDOWS_BROKER_TASK_NAME,
          exists: false,
          execute: '',
          arguments: '',
          workingDirectory: '',
        },
        {
          name: WINDOWS_PTY_HOST_TASK_NAME,
          exists: true,
          execute: 'C:\\other\\runtime\\node.exe',
          arguments: '"C:\\other\\current\\main.mjs" pty-host --root "C:\\other"',
          workingDirectory: 'C:\\other',
          hasEnabledLogonTrigger: true,
          settings: RELIABLE_SETTINGS,
        },
      ]),
    )
    const skippedRes = await repairStarhiveWindowsScheduledTasks({
      root,
      platform: 'win32',
      runPowerShell,
    })
    expect(skippedRes.migrated).toEqual([])
    expect(skippedRes.skipped).toEqual([WINDOWS_BROKER_TASK_NAME, WINDOWS_PTY_HOST_TASK_NAME])

    const failingRes = await repairStarhiveWindowsScheduledTasks({
      root,
      platform: 'win32',
      runPowerShell: async () => {
        throw new Error('powershell unavailable')
      },
    })
    expect(failingRes).toEqual({ migrated: [], vbsUpdated: [], skipped: [] })
  })

  it('idempotently upgrades 0.86.0 VBS wrappers without log redirection even when tasks are already migrated', async () => {
    const root = makeTempRoot()
    mkdirSync(join(root, 'state'), { recursive: true })
    // 模拟 0.86.0 已迁移节点：计划任务已是 wscript.exe，但 .vbs 无日志重定向
    const legacyBrokerVbs = buildHiddenLaunchVbs({
      exe: join(root, 'runtime', 'node.exe'),
      args: `"${join(root, 'launcher', 'launcher.mjs')}" --root "${root}" -- run --zero-hub`,
      workingDirectory: root,
    })
    const legacyPtyVbs = buildHiddenLaunchVbs({
      exe: join(root, 'runtime', 'node.exe'),
      args: `"${join(root, 'current', 'main.mjs')}" pty-host --root "${root}"`,
      workingDirectory: root,
    })
    writeFileSync(brokerTaskVbsPath(root), encodeUtf16LeWithBom(legacyBrokerVbs))
    writeFileSync(ptyHostTaskVbsPath(root), encodeUtf16LeWithBom(legacyPtyVbs))

    const runPowerShell = vi.fn(async () =>
      JSON.stringify([
        {
          name: WINDOWS_BROKER_TASK_NAME,
          exists: true,
          execute: 'C:\\Windows\\System32\\wscript.exe',
          arguments: buildHiddenTaskArgument(brokerTaskVbsPath(root)),
          workingDirectory: root,
          hasEnabledLogonTrigger: true,
          settings: RELIABLE_SETTINGS,
        },
        {
          name: WINDOWS_PTY_HOST_TASK_NAME,
          exists: true,
          execute: 'C:\\Windows\\System32\\wscript.exe',
          arguments: buildHiddenTaskArgument(ptyHostTaskVbsPath(root)),
          workingDirectory: root,
          hasEnabledLogonTrigger: true,
          settings: RELIABLE_SETTINGS,
        },
      ]),
    )

    const first = await repairStarhiveWindowsScheduledTasks({
      root,
      platform: 'win32',
      runPowerShell,
    })
    expect(first.migrated).toEqual([])
    expect(first.vbsUpdated).toEqual([WINDOWS_BROKER_TASK_NAME, WINDOWS_PTY_HOST_TASK_NAME])
    expect(runPowerShell).toHaveBeenCalledTimes(1)
    expect(readFileSync(brokerTaskVbsPath(root)).subarray(2).toString('utf16le')).toContain('broker-task.log')
    expect(readFileSync(ptyHostTaskVbsPath(root)).subarray(2).toString('utf16le')).toContain('pty-host.log')

    // 再次执行完全幂等
    const second = await repairStarhiveWindowsScheduledTasks({
      root,
      platform: 'win32',
      runPowerShell,
    })
    expect(second.migrated).toEqual([])
    expect(second.vbsUpdated).toEqual([])
  })

  it('install-win.ps1 registers hidden wscript scheduled tasks with UTF-16 LE VBS wrappers, log redirection, and keep-alive settings', () => {
    const ps1 = readFileSync(resolve(import.meta.dirname, '../../../../scripts/install-win.ps1'), 'utf8')
    expect(ps1).toContain('Write-HiddenLaunchVbs')
    expect(ps1).toContain('starhive-pty-host.vbs')
    expect(ps1).toContain('starhive-broker.vbs')
    expect(ps1).toContain('broker-task.log')
    expect(ps1).toContain('pty-host.log')
    expect(ps1).toContain('%ComSpec%')
    expect(ps1).toContain('/d /s /c')
    expect(ps1).toContain('System32\\wscript.exe')
    expect(ps1).toContain('//B //Nologo')
    expect(ps1).toContain('shell.Run(')
    expect(ps1).toContain(', 0, True)')
    expect(ps1).toContain('-StartWhenAvailable')
    expect(ps1).toContain('-MultipleInstances IgnoreNew')
    expect(ps1).toContain('-RestartCount 999')
    expect(ps1).toContain('-ExecutionTimeLimit ([TimeSpan]::Zero)')
  })
})
