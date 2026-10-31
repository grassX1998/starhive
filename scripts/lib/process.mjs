/**
 * Deterministic child-process helpers for acceptance scripts.
 *
 * Every tracked child is killed by its exact PID (never by name), first with
 * SIGTERM and then SIGKILL after a bounded grace period. `runCommand` is a thin
 * `spawnSync` wrapper that preserves real exit codes and captured output.
 *
 * @module scripts/lib/process
 */
import { spawn, spawnSync } from 'node:child_process'
import { sleep } from './wait.mjs'

/**
 * Run a command synchronously and return `{ status, stdout, stderr }`.
 * A non-zero/signal exit is returned, never thrown, so callers decide.
 */
export function runCommand(command, args, options = {}) {
  const result = spawnSync(command, args, {
    encoding: 'utf8',
    timeout: 600_000,
    ...options,
  })
  return {
    status: result.status,
    signal: result.signal,
    stdout: result.stdout ?? '',
    stderr: result.stderr ?? '',
    error: result.error,
  }
}

/**
 * Stop one child process tree owned by this run.
 *
 * Only the passed child is signalled; no name-based `pkill` is ever used.
 */
export async function stopChild(child, { graceMs = 3_000, signal = 'SIGTERM' } = {}) {
  if (child === undefined || child === null) return
  if (child.exitCode !== null || child.signalCode !== null) return
  try {
    child.kill(signal)
  } catch {
    return
  }
  const deadline = Date.now() + graceMs
  while (Date.now() < deadline) {
    if (child.exitCode !== null || child.signalCode !== null) return
    await sleep(50)
  }
  try {
    child.kill('SIGKILL')
  } catch {
    /* already gone */
  }
}

/** Spawn a child and register it in `registry` for deterministic teardown. */
export function spawnTracked(registry, command, args, options = {}) {
  const child = spawn(command, args, { stdio: 'ignore', ...options })
  registry.push(child)
  return child
}

/** Stop every registered child in reverse start order. */
export async function stopAll(registry, options = {}) {
  for (const child of registry.splice(0).reverse()) await stopChild(child, options)
}
