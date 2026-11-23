import { spawn } from 'node:child_process'
import { closeSync, mkdirSync, openSync, readFileSync, unlinkSync } from 'node:fs'
import { join, resolve } from 'node:path'

export const DEV_STATE_FILE = 'dev-local.json'

function readStateFile(root) {
  try {
    return JSON.parse(readFileSync(join(root, DEV_STATE_FILE), 'utf8'))
  } catch {
    return undefined
  }
}

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error.code === 'EPERM'
  }
}

function cmdlineOf(pid) {
  try {
    return readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0').filter(Boolean)
  } catch {
    return []
  }
}

function belongsToRoot(pid, root, entryName) {
  const parts = cmdlineOf(pid)
  if (parts.length === 0) return false
  return parts.some(part => {
    const absolute = resolve(part)
    return (
      absolute.endsWith(entryName) &&
      absolute.startsWith(`${root}${process.platform === 'win32' ? '\\' : '/'}`)
    )
  })
}

async function waitPidGone(pid, timeoutMs) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (!pidAlive(pid)) return true
    await new Promise(resolveWait => setTimeout(resolveWait, 50))
  }
  return !pidAlive(pid)
}

async function stopPid(pid, root, entryName, warn) {
  if (!pidAlive(pid)) return
  if (!belongsToRoot(pid, root, entryName)) {
    warn(`skip stopping pid ${pid}: cmdline does not belong to ${root}`)
    return
  }
  try {
    process.kill(pid, 'SIGTERM')
  } catch {
    return
  }
  if (await waitPidGone(pid, 8000)) return
  warn(`pid ${pid} did not exit after SIGTERM; sending SIGKILL`)
  try {
    process.kill(-pid, 'SIGKILL')
  } catch {
    try {
      process.kill(pid, 'SIGKILL')
    } catch {
      // already gone
    }
  }
  await waitPidGone(pid, 3000)
}

export async function stopRecordedPids(root, warn) {
  const state = readStateFile(root)
  if (state !== undefined) {
    // 先停 broker，再停 gateway。
    if (typeof state.brokerLauncherPid === 'number') {
      await stopPid(state.brokerLauncherPid, join(root, 'broker'), 'launcher.mjs', warn)
    }
    if (typeof state.gatewayLauncherPid === 'number') {
      await stopPid(state.gatewayLauncherPid, join(root, 'hub'), 'launcher.mjs', warn)
    }
  }
  // launcher 被 SIGKILL 时可能留下孤儿 main.mjs：只按记录到的 PID 与 cmdline 清理。
  for (const name of ['broker', 'hub']) {
    const childFile = join(root, name, 'state', 'launcher-child.json')
    let childPid
    try {
      childPid = JSON.parse(readFileSync(childFile, 'utf8')).pid
    } catch {
      childPid = undefined
    }
    if (typeof childPid !== 'number' || !pidAlive(childPid)) continue
    if (!belongsToRoot(childPid, join(root, name), 'main.mjs')) continue
    try {
      process.kill(-childPid, 'SIGTERM')
    } catch {
      try {
        process.kill(childPid, 'SIGTERM')
      } catch {
        // already gone
      }
    }
    if (await waitPidGone(childPid, 5000)) continue
    try {
      process.kill(-childPid, 'SIGKILL')
    } catch {
      try {
        process.kill(childPid, 'SIGKILL')
      } catch {
        // already gone
      }
    }
    await waitPidGone(childPid, 2000)
  }
  try {
    unlinkSync(join(root, DEV_STATE_FILE))
  } catch {
    // no state file
  }
}

export function startLauncher(root, name, env, childArgs) {
  const logDir = join(root, 'logs')
  mkdirSync(logDir, { recursive: true })
  const logFile = join(logDir, `${name}.log`)
  const fd = openSync(logFile, 'a')
  let proc
  try {
    proc = spawn(
      process.execPath,
      [
        join(root, 'launcher.mjs'),
        '--root',
        root,
        '--confirm-ms',
        '3000',
        '--term-grace-ms',
        '1000',
        '--backoff-ms',
        '200',
        '--backoff-max-ms',
        '2000',
        '--hook-timeout-ms',
        '10000',
        ...(childArgs.length > 0 ? ['--', ...childArgs] : []),
      ],
      {
        cwd: root,
        detached: true,
        env: { ...process.env, STARHIVE_ROOT: root, ...env },
        stdio: ['ignore', fd, fd],
      },
    )
  } finally {
    closeSync(fd)
  }
  return { pid: proc.pid, logFile }
}

export function readLogTail(path, lines = 40) {
  try {
    return readFileSync(path, 'utf8').split('\n').slice(-lines).join('\n').trim()
  } catch {
    return ''
  }
}
