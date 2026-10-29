import { closeSync, fsyncSync, openSync, unlinkSync } from 'node:fs'
import { homedir } from 'node:os'
import path from 'node:path'

/** UTC ISO-8601 timestamp used by every core-store table. */
export function nowIso(): string {
  return new Date().toISOString()
}

/** Expand a leading `~` and resolve relative paths against `base`. */
export function resolvePath(input: string, base: string): string {
  let value = input
  if (value === '~') value = homedir()
  else if (value.startsWith('~/')) value = path.join(homedir(), value.slice(2))
  return path.isAbsolute(value) ? value : path.resolve(base, value)
}

/** Resolve `STARHIVE_HOME`: explicit option → env → `~/.local/share/starhive`. */
export function resolveHome(explicit?: string): string {
  const explicitValue = explicit?.trim()
  const envValue = process.env.STARHIVE_HOME?.trim()
  const value =
    explicitValue !== undefined && explicitValue !== ''
      ? explicitValue
      : envValue !== undefined && envValue !== ''
        ? envValue
        : undefined
  return path.resolve(
    value === undefined
      ? path.join(homedir(), '.local', 'share', 'starhive')
      : resolvePath(value, process.cwd()),
  )
}

/**
 * Resolve a publish path and confine it to `root`.
 *
 * Absolute paths and `..` escapes are rejected so intent rows and repository
 * callers cannot write outside STARHIVE_HOME.
 */
export function resolveWithin(root: string, relPath: string): string {
  if (relPath.length === 0) throw new Error('path must not be empty')
  if (path.isAbsolute(relPath)) {
    throw new Error(`path must be relative to STARHIVE_HOME: ${relPath}`)
  }
  const resolved = path.resolve(root, relPath)
  const rel = path.relative(root, resolved)
  if (rel === '' || rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
    throw new Error(`path escapes STARHIVE_HOME: ${relPath}`)
  }
  return resolved
}

/** Flush a file's data to disk (used before the atomic rename). */
export function fsyncFile(filePath: string): void {
  const fd = openSync(filePath, 'r+')
  try {
    fsyncSync(fd)
  } finally {
    closeSync(fd)
  }
}

/** Best-effort directory fsync so the rename itself is durable on POSIX. */
export function fsyncDir(dirPath: string): void {
  let fd: number | undefined
  try {
    fd = openSync(dirPath, 'r')
    fsyncSync(fd)
  } catch {
    // Directories cannot be fsynced on every platform; the rename is still atomic.
  } finally {
    if (fd !== undefined) closeSync(fd)
  }
}

/** Best-effort temp-file cleanup; never masks the original error. */
export function removeQuietly(filePath: string): void {
  try {
    unlinkSync(filePath)
  } catch {
    // already gone
  }
}
