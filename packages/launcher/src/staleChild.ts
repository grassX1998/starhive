import { readFileSync, unlinkSync } from 'node:fs'
import path from 'node:path'

import {
  captureChildIdentity,
  inspectWindowsChildOwnership,
  isDarwinProcessModel,
  isOurChild,
  isPidAlive,
  isWindowsProcessModel,
  killGroup,
  readChildIdentity,
  sleep,
} from './processControl'
import { atomicWriteFile, stateDir } from './txn'

const CHILD_PID_FILE = 'launcher-child.json'
const GEN_FILE = 'launch-gen.json'

export interface ChildPidInfo {
  pid: number
  gen: number
  entry: string
}

export function genFilePath(root: string): string {
  return path.join(stateDir(root), GEN_FILE)
}

export function childPidFilePath(root: string): string {
  return path.join(stateDir(root), CHILD_PID_FILE)
}

export function readPersistedGen(root: string): number {
  try {
    const parsed = JSON.parse(readFileSync(genFilePath(root), 'utf8')) as { gen?: unknown }
    return typeof parsed.gen === 'number' && Number.isFinite(parsed.gen) && parsed.gen >= 0
      ? parsed.gen
      : 0
  } catch {
    return 0
  }
}

export function allocateGen(root: string, floor = 0): number {
  const gen = Math.max(readPersistedGen(root), Number.isFinite(floor) ? floor : 0) + 1
  atomicWriteFile(genFilePath(root), `${JSON.stringify({ gen })}\n`, { mode: 0o600 })
  return gen
}

export function writeChildPid(root: string, state: ChildPidInfo): void {
  const identity = captureChildIdentity(state.pid)
  const record: Record<string, unknown> = {
    pid: state.pid,
    gen: state.gen,
    entry: state.entry,
    // 仅用于展示/日志；进程身份判断只认 bootId + pidStart。
    startedAt: new Date().toISOString(),
  }
  if (identity !== null) {
    record.bootId = identity.bootId
    record.pidStart = identity.pidStart
  }
  atomicWriteFile(childPidFilePath(root), `${JSON.stringify(record)}\n`, { mode: 0o600 })
}

export function clearChildPid(root: string, pid: number): void {
  try {
    const parsed = JSON.parse(readFileSync(childPidFilePath(root), 'utf8')) as { pid?: unknown }
    if (parsed.pid === pid) unlinkSync(childPidFilePath(root))
  } catch {
    // missing or unreadable: nothing to clear
  }
}

export interface StaleChildOptions {
  root: string
  termGraceMs: number
  isShuttingDown: () => boolean
  log: (event: string, fields?: Record<string, unknown>) => void
  warn: (message: string) => void
}

/** 身份无法确认：不发信号也不重复启动，记告警后等待它自己退出。 */
async function waitForUnknownStaleChild(opts: StaleChildOptions, pid: number): Promise<void> {
  opts.log('stale_child_unknown_identity', { pid, reason: 'identity_unverifiable' })
  opts.warn(
    `cannot verify stale child pid ${pid}; not signalling it and not starting a duplicate`,
  )
  while (!opts.isShuttingDown() && isPidAlive(pid)) await sleep(250)
  if (opts.isShuttingDown()) return
  try {
    unlinkSync(childPidFilePath(opts.root))
  } catch {
    // ignore
  }
}

/** Kill a child left behind when the previous launcher was SIGKILLed. */
export async function killStaleChild(opts: StaleChildOptions): Promise<void> {
  const pidPath = childPidFilePath(opts.root)
  let record: { pid?: unknown; bootId?: unknown; pidStart?: unknown }
  try {
    record = JSON.parse(readFileSync(pidPath, 'utf8')) as typeof record
  } catch {
    return
  }
  const pid = typeof record.pid === 'number' ? record.pid : 0
  if (pid <= 0 || pid === process.pid || !isPidAlive(pid)) {
    try {
      unlinkSync(pidPath)
    } catch {
      // ignore
    }
    return
  }
  const persistedBootId =
    typeof record.bootId === 'string' && record.bootId !== '' ? record.bootId : null
  const persistedPidStart =
    typeof record.pidStart === 'string' && record.pidStart !== '' ? record.pidStart : null

  let ours = false
  if (persistedBootId !== null && persistedPidStart !== null) {
    const identity = readChildIdentity(pid)
    if (identity === null) {
      if (isWindowsProcessModel()) {
        const ownership = inspectWindowsChildOwnership(pid, opts.root)
        if (ownership === 'ours') {
          opts.log('stale_child_identity_fallback', { pid, ownership: 'ours' })
          ours = true
        } else if (ownership === 'not_ours') {
          opts.log('stale_child_skipped', { pid, reason: 'not_our_child_fallback' })
          try {
            unlinkSync(pidPath)
          } catch {
            // ignore
          }
          return
        } else {
          await waitForUnknownStaleChild(opts, pid)
          return
        }
      } else {
        // 无法读取当前身份：既不能确认也不能否认，等待而不是猜测。
        await waitForUnknownStaleChild(opts, pid)
        return
      }
    } else if (identity.bootId !== persistedBootId) {
      opts.log('stale_child_skipped', { pid, reason: 'boot_mismatch' })
      try {
        unlinkSync(pidPath)
      } catch {
        // ignore
      }
      return
    } else if (identity.pidStart !== persistedPidStart) {
      opts.log('stale_child_skipped', { pid, reason: 'pid_start_mismatch' })
      try {
        unlinkSync(pidPath)
      } catch {
        // ignore
      }
      return
    } else {
      ours = true
    }
  } else if (isDarwinProcessModel()) {
    // 旧记录没有身份信息，darwin 上又没有 /proc 可佐证：按身份不明处理。
    await waitForUnknownStaleChild(opts, pid)
    return
  } else {
    // Linux 兼容旧记录：仍用 /proc cmdline 判定（旧 launcher 的行为）。
    ours = isOurChild(pid, opts.root)
  }
  if (!ours) {
    opts.log('stale_child_skipped', { pid, reason: 'not_our_child' })
    try {
      unlinkSync(pidPath)
    } catch {
      // ignore
    }
    return
  }
  opts.log('stale_child_kill', { pid })
  killGroup(pid, 'SIGTERM')
  const deadline = Date.now() + opts.termGraceMs
  while (Date.now() < deadline && isPidAlive(pid)) await sleep(25)
  if (isPidAlive(pid)) {
    killGroup(pid, 'SIGKILL')
    const hardDeadline = Date.now() + 1_000
    while (Date.now() < hardDeadline && isPidAlive(pid)) await sleep(25)
  }
  try {
    unlinkSync(pidPath)
  } catch {
    // ignore
  }
}
