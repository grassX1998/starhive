import { spawn, spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'

import {
  MAX_SUDO_OUTPUT_BYTES,
  SUDOD_KILL_GRACE_MS,
  type SudodExecParams,
  type SudodExecResult,
} from './sudodClient.js'

const PROBE_TIMEOUT_MS = 2_000

/**
 * 固定只读 POSIX shell 引导脚本（绝不拼接用户输入）：
 * 在 `unshare --mount --propagation slave` 创建的子进程私有 mount namespace 中，
 * 对每个受保护目录挂载 `mode=0000,ro,size=4k` 的空 tmpfs 遮蔽，再 `exec "$@"` 原地执行目标命令。
 */
export const CHILD_MOUNT_ISOLATION_SCRIPT = [
  'n="$1"; shift',
  'i=0',
  'while [ "$i" -lt "$n" ]; do',
  '  d="$1"; shift',
  '  if [ -d "$d" ]; then',
  '    mount -t tmpfs -o ro,nosuid,nodev,noexec,mode=0000,size=4k tmpfs "$d"',
  '  fi',
  '  i=$((i + 1))',
  'done',
  'exec "$@"',
].join('\n')

export interface RunPrivilegedChildOptions {
  mountMaskDirs?: readonly string[]
  unsharePath?: string
}

export function resolveUnshareBinary(override?: string): string {
  if (override?.trim()) return override.trim()
  for (const candidate of ['/usr/bin/unshare', '/bin/unshare']) {
    if (existsSync(candidate)) return candidate
  }
  return 'unshare'
}

/**
 * 构造 Linux 子进程独立 Mount Namespace 隔离启动参数。
 * 所有遮蔽目录与目标命令参数均通过位置参数传递，无 shell 拼接注入面。
 */
export function buildChildMountIsolationSpawn(
  file: string,
  args: readonly string[],
  maskDirs: readonly string[],
  unsharePath?: string,
): { file: string; args: string[] } {
  const uniqueMasks = [...new Set(maskDirs.filter(d => d.trim().length > 0))]
  return {
    file: resolveUnshareBinary(unsharePath),
    args: [
      '--mount',
      '--propagation',
      'slave',
      '--',
      '/bin/sh',
      '-euc',
      CHILD_MOUNT_ISOLATION_SCRIPT,
      '--',
      String(uniqueMasks.length),
      ...uniqueMasks,
      file,
      ...args,
    ],
  }
}

/**
 * 探测当前 Linux 进程是否可创建私有 mount namespace（`unshare --mount --propagation slave`）。
 * 非 Linux 或无法创建时返回 `false`。
 */
export function probeChildMountNamespaceSupport(
  platform: NodeJS.Platform = process.platform,
  unsharePath?: string,
): boolean {
  if (platform !== 'linux') return false
  if (typeof process.getuid === 'function' && process.getuid() !== 0) return false
  try {
    const res = spawnSync(
      resolveUnshareBinary(unsharePath),
      ['--mount', '--propagation', 'slave', '--', '/bin/true'],
      {
        stdio: 'ignore',
        timeout: PROBE_TIMEOUT_MS,
        env: { PATH: '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin' },
      },
    )
    return res.status === 0
  } catch {
    return false
  }
}

function buildCleanRootEnv(): NodeJS.ProcessEnv {
  return {
    PATH: '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',
    HOME: '/root',
    LANG: process.env['LANG'] ?? 'C.UTF-8',
    LC_ALL: process.env['LC_ALL'] ?? process.env['LANG'] ?? 'C.UTF-8',
  }
}

function killProcessGroup(pid: number | undefined, signal: NodeJS.Signals): void {
  if (pid === undefined || pid <= 0) return
  try {
    process.kill(-pid, signal)
  } catch {
    try {
      process.kill(pid, signal)
    } catch {
      // 进程已退出。
    }
  }
}

/** 在当前进程直接执行命令（供 sudod 或单测复用，支持独立进程组 + 输出上限 + 超时强杀 + Linux 子进程 Mount NS 遮蔽）。 */
export function runPrivilegedChild(
  params: SudodExecParams,
  abortSignal?: AbortSignal,
  opts?: RunPrivilegedChildOptions,
): Promise<SudodExecResult> {
  return new Promise((resolvePromise, rejectPromise) => {
    const startedAt = Date.now()
    let file: string
    let args: string[]
    if (params.argv !== undefined && params.argv.length > 0) {
      file = params.argv[0]!
      args = params.argv.slice(1)
    } else if (params.shell !== undefined && params.shell.length > 0) {
      file = '/bin/sh'
      args = ['-c', params.shell]
    } else {
      rejectPromise(new Error('invalid exec params: argv or shell required'))
      return
    }

    const maskDirs = opts?.mountMaskDirs?.filter(d => d.trim().length > 0) ?? []
    if (maskDirs.length > 0) {
      const wrapped = buildChildMountIsolationSpawn(file, args, maskDirs, opts?.unsharePath)
      file = wrapped.file
      args = wrapped.args
    }

    const child = spawn(file, args, {
      cwd: params.cwd,
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: true,
      env: buildCleanRootEnv(),
    })

    const outChunks: Buffer[] = []
    const errChunks: Buffer[] = []
    let outBytes = 0
    let errBytes = 0
    let truncated = false
    let settled = false
    let killTimer: ReturnType<typeof setTimeout> | null = null

    const triggerKill = (): void => {
      killProcessGroup(child.pid, 'SIGTERM')
      killTimer = setTimeout(() => {
        killProcessGroup(child.pid, 'SIGKILL')
      }, SUDOD_KILL_GRACE_MS)
      killTimer.unref()
    }

    const timeoutHandle = setTimeout(() => {
      triggerKill()
    }, Math.max(1_000, params.timeoutMs))
    timeoutHandle.unref()

    const onAbort = (): void => triggerKill()
    abortSignal?.addEventListener('abort', onAbort, { once: true })

    const cleanup = (): void => {
      clearTimeout(timeoutHandle)
      if (killTimer !== null) clearTimeout(killTimer)
      abortSignal?.removeEventListener('abort', onAbort)
    }

    child.stdout?.on('data', (chunk: Buffer) => {
      if (outBytes >= MAX_SUDO_OUTPUT_BYTES) {
        truncated = true
        return
      }
      const remaining = MAX_SUDO_OUTPUT_BYTES - outBytes
      if (chunk.byteLength > remaining) {
        outChunks.push(chunk.subarray(0, remaining))
        outBytes = MAX_SUDO_OUTPUT_BYTES
        truncated = true
      } else {
        outChunks.push(chunk)
        outBytes += chunk.byteLength
      }
    })

    child.stderr?.on('data', (chunk: Buffer) => {
      if (errBytes >= MAX_SUDO_OUTPUT_BYTES) {
        truncated = true
        return
      }
      const remaining = MAX_SUDO_OUTPUT_BYTES - errBytes
      if (chunk.byteLength > remaining) {
        errChunks.push(chunk.subarray(0, remaining))
        errBytes = MAX_SUDO_OUTPUT_BYTES
        truncated = true
      } else {
        errChunks.push(chunk)
        errBytes += chunk.byteLength
      }
    })

    child.once('error', error => {
      if (settled) return
      settled = true
      cleanup()
      rejectPromise(error)
    })

    child.once('close', (code, sig) => {
      if (settled) return
      settled = true
      cleanup()
      resolvePromise({
        exitCode: code,
        signal: sig,
        stdout: Buffer.concat(outChunks).toString('utf8'),
        stderr: Buffer.concat(errChunks).toString('utf8'),
        truncated,
        durationMs: Math.max(0, Date.now() - startedAt),
      })
    })
  })
}
