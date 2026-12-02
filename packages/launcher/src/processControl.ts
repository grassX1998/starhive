import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import path from 'node:path'

export interface ChildIdentity {
  /** 系统启动标识：Linux boot_id；darwin `sysctl kern.boottime` 的 sec。 */
  bootId: string
  /** 进程出生时刻标识：Linux /proc stat starttime；darwin `ps -o lstart=`。 */
  pidStart: string
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms)
  })
}

/** 同一进程内同步等待少量毫秒（spawn 后 ps/proc 可能尚未就绪）。 */
export function syncSleep(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
}

export function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM'
  }
}

/**
 * 测试钩子：在 Linux CI 上模拟 darwin 的身份读取路径。
 * 生产环境不设置，直接使用 process.platform。
 */
function procPlatform(): NodeJS.Platform {
  const override = process.env.STARHIVE_LAUNCHER_PROC_PLATFORM
  if (override === 'darwin' || override === 'linux' || override === 'win32') return override
  return process.platform
}

export function isDarwinProcessModel(): boolean {
  return procPlatform() === 'darwin'
}

function isWindowsProcessModel(): boolean {
  return procPlatform() === 'win32'
}

function runWindowsPowerShell(command: string): string | null {
  try {
    const out = execFileSync(
      'powershell.exe',
      ['-NoLogo', '-NonInteractive', '-NoProfile', '-Command', command],
      { encoding: 'utf8', timeout: 2_500, windowsHide: true },
    ).trim()
    return out.length > 0 ? out : null
  } catch {
    return null
  }
}

function readBootId(): string | null {
  if (isWindowsProcessModel()) {
    return runWindowsPowerShell('(Get-CimInstance Win32_OperatingSystem).LastBootUpTime.ToString("o")')
  }
  if (isDarwinProcessModel()) {
    try {
      const out = execFileSync('sysctl', ['-n', 'kern.boottime'], {
        encoding: 'utf8',
        timeout: 2_000,
      })
      const match = /sec\s*=\s*(\d+)/.exec(out)
      if (match !== null) return match[1] ?? null
      const trimmed = out.trim()
      return trimmed === '' ? null : trimmed
    } catch {
      return null
    }
  }
  try {
    const value = readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim()
    return value === '' ? null : value
  } catch {
    return null
  }
}

function readPidStart(pid: number): string | null {
  if (isWindowsProcessModel()) {
    return runWindowsPowerShell(
      `$p = Get-CimInstance Win32_Process -Filter "ProcessId = ${pid}"; if ($p -and $p.CreationDate) { $p.CreationDate.ToString("o") }`,
    )
  }
  if (isDarwinProcessModel()) {
    try {
      const out = execFileSync('ps', ['-o', 'lstart=', '-p', String(pid)], {
        encoding: 'utf8',
        timeout: 2_000,
      })
      const value = out.trim()
      return value === '' ? null : value
    } catch {
      return null
    }
  }
  try {
    const raw = readFileSync(`/proc/${pid}/stat`, 'utf8')
    // comm 可能包含空格与括号，必须从最后一个 `)` 之后切分。
    const close = raw.lastIndexOf(')')
    if (close < 0) return null
    // 从 state（字段 3）开始，starttime 是第 22 个字段 = 下标 19。
    const fields = raw.slice(close + 2).split(' ')
    const start = fields[19]
    return start !== undefined && /^\d+$/.test(start) ? start : null
  } catch {
    return null
  }
}

export function readChildIdentity(pid: number): ChildIdentity | null {
  if (!Number.isInteger(pid) || pid <= 0) return null
  const bootId = readBootId()
  const pidStart = readPidStart(pid)
  if (bootId === null || pidStart === null) return null
  return { bootId, pidStart }
}

/** spawn 后立即取身份；darwin 的 ps 可能晚一拍，最多等 ~100ms。 */
export function captureChildIdentity(pid: number): ChildIdentity | null {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const identity = readChildIdentity(pid)
    if (identity !== null) return identity
    syncSleep(20)
  }
  return null
}

/** Signal the whole process group (POSIX) or kill the full process tree via taskkill (Windows). */
export function killGroup(pid: number, signal: NodeJS.Signals): void {
  if (!Number.isInteger(pid) || pid <= 0) return
  if (process.platform === 'win32') {
    try {
      execFileSync('taskkill', ['/PID', String(pid), '/T', '/F'], {
        stdio: 'ignore',
        timeout: 3_000,
        windowsHide: true,
      })
      return
    } catch {
      try {
        process.kill(pid)
      } catch {
        // already gone
      }
      return
    }
  }
  try {
    process.kill(-pid, signal)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ESRCH') return
    try {
      process.kill(pid, signal)
    } catch {
      // already gone
    }
  }
}

/** Best effort: check the stale pid really belongs to this root's main.mjs. */
export function isOurChild(pid: number, root: string): boolean {
  if (isWindowsProcessModel()) {
    const cmdline = runWindowsPowerShell(
      `(Get-CimInstance Win32_Process -Filter "ProcessId = ${pid}").CommandLine`,
    )
    if (cmdline === null) return false
    const lowerCmd = cmdline.toLowerCase()
    const lowerRoot = path.resolve(root).toLowerCase()
    return lowerCmd.includes('main.mjs') && lowerCmd.includes(lowerRoot)
  }
  try {
    const raw = readFileSync(`/proc/${pid}/cmdline`, 'utf8')
    const rootPrefix = `${path.resolve(root)}${path.sep}`
    return raw
      .split('\0')
      .filter((part) => part !== '')
      .some((part) => part.endsWith('main.mjs') && path.resolve(part).startsWith(rootPrefix))
  } catch {
    return false
  }
}
