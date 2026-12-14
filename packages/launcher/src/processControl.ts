import { execFileSync, type StdioOptions } from 'node:child_process'
import { closeSync, mkdirSync, openSync, readFileSync, renameSync, statSync } from 'node:fs'
import path from 'node:path'

/** Windows 下 launcher 接管子进程 stdout/stderr 的默认日志文件名（位于 `<root>/state/`）。 */
export const WINDOWS_BROKER_LOG_FILE = 'broker-task.log'
/** Windows 下单日志文件超过该阈值（10 MiB）时尝试轮转至 `.1`。 */
export const WINDOWS_LOG_ROTATE_BYTES = 10 * 1024 * 1024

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

export function isWindowsProcessModel(): boolean {
  return procPlatform() === 'win32'
}

let cachedBootId: { platform: NodeJS.Platform; value: string } | null = null

/** 仅用于测试重置系统 bootId 进程级缓存。 */
export function resetProcessControlCacheForTests(): void {
  cachedBootId = null
}

function runWindowsPowerShell(command: string): string | null {
  try {
    const out = execFileSync(
      'powershell.exe',
      ['-NoLogo', '-NonInteractive', '-NoProfile', '-Command', command],
      { encoding: 'utf8', timeout: 4_000, windowsHide: true },
    ).trim()
    return out.length > 0 ? out : null
  } catch {
    return null
  }
}

function readBootId(): string | null {
  const platform = procPlatform()
  if (cachedBootId !== null && cachedBootId.platform === platform) {
    return cachedBootId.value
  }
  let value: string | null = null
  if (platform === 'win32') {
    value = runWindowsPowerShell('(Get-CimInstance Win32_OperatingSystem).LastBootUpTime.ToString("o")')
  } else if (platform === 'darwin') {
    try {
      const out = execFileSync('sysctl', ['-n', 'kern.boottime'], {
        encoding: 'utf8',
        timeout: 2_000,
      })
      const match = /sec\s*=\s*(\d+)/.exec(out)
      if (match !== null) value = match[1] ?? null
      else {
        const trimmed = out.trim()
        value = trimmed === '' ? null : trimmed
      }
    } catch {
      value = null
    }
  } else {
    try {
      const raw = readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim()
      value = raw === '' ? null : raw
    } catch {
      value = null
    }
  }
  if (value !== null) {
    cachedBootId = { platform, value }
  }
  return value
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

function readWindowsChildIdentity(pid: number): ChildIdentity | null {
  if (cachedBootId !== null && cachedBootId.platform === 'win32') {
    const pidStart = readPidStart(pid)
    return pidStart === null ? null : { bootId: cachedBootId.value, pidStart }
  }
  // 首次在 Windows 上采集身份时合并为单次 PowerShell CIM 查询，同时缓存 bootId
  const combined = runWindowsPowerShell(
    `$os = (Get-CimInstance Win32_OperatingSystem).LastBootUpTime; $p = Get-CimInstance Win32_Process -Filter "ProcessId = ${pid}"; if ($os -and $p -and $p.CreationDate) { "$($os.ToString('o'))|$($p.CreationDate.ToString('o'))" }`,
  )
  if (combined === null) return null
  const sep = combined.indexOf('|')
  if (sep <= 0 || sep >= combined.length - 1) return null
  const bootId = combined.slice(0, sep).trim()
  const pidStart = combined.slice(sep + 1).trim()
  if (bootId === '' || pidStart === '') return null
  cachedBootId = { platform: 'win32', value: bootId }
  return { bootId, pidStart }
}

export function readChildIdentity(pid: number): ChildIdentity | null {
  if (!Number.isInteger(pid) || pid <= 0) return null
  if (isWindowsProcessModel()) {
    return readWindowsChildIdentity(pid)
  }
  const bootId = readBootId()
  const pidStart = readPidStart(pid)
  if (bootId === null || pidStart === null) return null
  return { bootId, pidStart }
}

/** spawn 后立即取身份；darwin 的 ps 可能晚一拍，最多等 ~100ms；Windows 下避免 PowerShell 重复同步阻塞事件循环，最多尝试 2 次。 */
export function captureChildIdentity(pid: number): ChildIdentity | null {
  const maxAttempts = isWindowsProcessModel() ? 2 : 5
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    const identity = readChildIdentity(pid)
    if (identity !== null) return identity
    if (attempt + 1 < maxAttempts) syncSleep(20)
  }
  return null
}

/** Signal the whole process group (POSIX) or deliver graceful/force termination on Windows. */
export function killGroup(
  pid: number,
  signal: NodeJS.Signals,
  execSyncImpl: typeof execFileSync = execFileSync,
): void {
  if (!Number.isInteger(pid) || pid <= 0) return
  if (isWindowsProcessModel()) {
    // Windows 无原生 SIGHUP 重载语义，切勿误触发 taskkill /F 强杀健康子进程。
    if (signal === 'SIGHUP') return
    if (signal === 'SIGTERM' || signal === 'SIGINT') {
      try {
        execSyncImpl('taskkill', ['/PID', String(pid), '/T'], {
          stdio: 'ignore',
          timeout: 3_000,
          windowsHide: true,
        })
      } catch {
        // 无窗口控制台进程拒绝非强制 WM_CLOSE 时不立刻硬杀，交由 stopChild 在 termGraceMs 后发 SIGKILL。
      }
      return
    }
    try {
      execSyncImpl('taskkill', ['/PID', String(pid), '/T', '/F'], {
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

/** 校验 Windows 命令行是否指向当前 root 下的 main.mjs，避免前缀碰撞（如 C:\starhive 误匹配 C:\starhive-other）。 */
export function matchesWindowsChildCommandLine(cmdline: string, root: string): boolean {
  const normalizedCmd = cmdline.replace(/\//g, '\\').toLowerCase()
  if (!/(?:^|[\s"'\\])main\.mjs(?:$|[\s"'])/.test(normalizedCmd)) {
    return false
  }
  const isWinAbs = /^[a-zA-Z]:[\\/]|^\\\\/.test(root)
  const resolvedRoot = (isWinAbs ? path.win32.resolve(root) : path.resolve(root))
    .replace(/\//g, '\\')
    .toLowerCase()
  const trimmedRoot =
    /^[a-z]:\\$/.test(resolvedRoot) ? resolvedRoot : resolvedRoot.replace(/\\+$/, '')
  const rootPrefix = trimmedRoot.endsWith('\\') ? trimmedRoot : `${trimmedRoot}\\`

  let fromIndex = 0
  while (fromIndex < normalizedCmd.length) {
    const idx = normalizedCmd.indexOf(rootPrefix, fromIndex)
    if (idx < 0) return false
    if (idx === 0 || /[\s"'=]/.test(normalizedCmd[idx - 1]!)) {
      return true
    }
    fromIndex = idx + 1
  }
  return false
}

/**
 * 为 launcher 子进程准备 stdio 配置：
 * - POSIX（systemd / launchd）：保持 `['ignore', 'inherit', 'inherit', 'ipc']` 由宿主服务管理器接管日志；
 * - Windows（计划任务隐藏 wscript 启动无控制台句柄）：`detached: true` + `inherit` 会导致 `main.mjs`
 *   启动即退出 1，改为追加写入 `<root>/state/broker-task.log`（超阈值时 best-effort 轮转至 `.1`），
 *   打开失败时安全降级为 `'ignore'`。
 */
export function openChildStdio(
  root: string,
  onError?: (error: unknown) => void,
  options?: { rotateBytes?: number; renameSyncImpl?: typeof renameSync },
): { stdio: StdioOptions; close: () => void } {
  if (!isWindowsProcessModel()) {
    return { stdio: ['ignore', 'inherit', 'inherit', 'ipc'], close: () => {} }
  }
  const statePath = path.join(path.resolve(root), 'state')
  const logPath = path.join(statePath, WINDOWS_BROKER_LOG_FILE)
  const rotateBytes = options?.rotateBytes ?? WINDOWS_LOG_ROTATE_BYTES
  const renameImpl = options?.renameSyncImpl ?? renameSync
  let fd: number | null = null
  try {
    mkdirSync(statePath, { recursive: true })
    if (rotateBytes > 0) {
      try {
        const size = statSync(logPath).size
        if (size >= rotateBytes) {
          renameImpl(logPath, `${logPath}.1`)
        }
      } catch {
        // 日志尚不存在或被父进程重定向句柄占用无法重命名时忽略，继续追加写入
      }
    }
    fd = openSync(logPath, 'a')
    return {
      stdio: ['ignore', fd, fd, 'ipc'],
      close: () => {
        if (fd === null) return
        const toClose = fd
        fd = null
        try {
          closeSync(toClose)
        } catch {
          // ignore
        }
      },
    }
  } catch (error) {
    onError?.(error)
    return { stdio: ['ignore', 'ignore', 'ignore', 'ipc'], close: () => {} }
  }
}

const BENIGN_STDIO_ERROR_CODES = new Set(['EPIPE', 'EBADF', 'EOF', 'EINVAL', 'ENXIO'])

/**
 * 在 Windows 无控制台隐藏启动场景下，忽略 stdout/stderr 因无效句柄触发的流错误，
 * 避免日志输出反向引发未捕获异常导致进程崩溃。
 */
export function installStdioErrorGuards(
  stdout: NodeJS.WriteStream = process.stdout,
  stderr: NodeJS.WriteStream = process.stderr,
): void {
  const onStdioError = (error: NodeJS.ErrnoException): void => {
    if (error.code !== undefined && BENIGN_STDIO_ERROR_CODES.has(error.code)) return
  }
  stdout.on('error', onStdioError)
  stderr.on('error', onStdioError)
}

/** 安全写入 stderr，吞掉隐藏无控制台场景下的无效句柄错误。 */
export function safeWriteStderr(message: string): void {
  try {
    process.stderr.write(message)
  } catch {
    // ignore broken/invalid stdio handle
  }
}

/**
 * Windows 下当 CIM CreationDate 身份查询超时时的命令行降级归属判定：
 * - `'ours'`：明确属于当前 root 的 main.mjs；
 * - `'not_ours'`：读到了其他进程的命令行（PID 已被复用）；
 * - `'unknown'`：命令行也无法读取（权限不足或查询失败）。
 */
export function inspectWindowsChildOwnership(
  pid: number,
  root: string,
): 'ours' | 'not_ours' | 'unknown' {
  const cmdline = runWindowsPowerShell(
    `(Get-CimInstance Win32_Process -Filter "ProcessId = ${pid}").CommandLine`,
  )
  if (cmdline === null) return 'unknown'
  return matchesWindowsChildCommandLine(cmdline, root) ? 'ours' : 'not_ours'
}

/** Best effort: check the stale pid really belongs to this root's main.mjs. */
export function isOurChild(pid: number, root: string): boolean {
  if (isWindowsProcessModel()) {
    return inspectWindowsChildOwnership(pid, root) === 'ours'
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
